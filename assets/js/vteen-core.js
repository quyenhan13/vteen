/**
 * VTEEN CORE ENGINE V2 - Git-Native Sharded Storage & Atomic Tree Commits
 */
(function (window) {
    'use strict';

    if (window.location.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname)) {
        window.location.replace('https:' + window.location.href.substring(window.location.protocol.length));
    }

    const FALLBACK_POSTER = 'uploads/posters/poster_1777079252132.jpg';
    const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
    const LOGIN_MAX_ATTEMPTS = 5;
    const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
    const VERSION_TTL_MS = 60 * 1000;

    const STORAGE_KEYS = {
        SESSION: 'vteen_auth_session_v1',
        LOGIN_GUARD: 'vteen_login_guard_v1',
        GH_CONFIG: 'vteen_github_config_v2',
        GH_TOKEN_SESS: 'vteen_gh_token_sess_v1',
        GD_CONFIG: 'vteen_gdrive_config_v1',
        GD_SECRET: 'vteen_gd_secret_sess_v1',
        GD_QUOTA_CACHE: 'vteen_gdrive_quota_v1',
        VERSION_CACHE: 'vteen_version_cache_v2',
        CATALOG_CACHE: 'vteen_catalog_v2',
        SERIES_PREFIX: 'vteen_series_v2:',
        IMAGES_CACHE: 'vteen_images_v2',
        DRIVE_CACHE: 'vteen_drive_v2',
        USERS_CACHE: 'vteen_users_override_v1'
    };

    // Clean obsolete monolithic localStorage keys (~1.5MB+ freed)
    try {
        [
            'vteen_movies_override_v1',
            'vteen_movies_override_v2',
            'vteen_movies_override_v3',
            'vteen_movies_override_v4',
            'vteen_movies_override_v5',
            'vteen_images_override_v1',
            'vteen_drive_override_v1',
            'vteen_data_version_v1'
        ].forEach(k => localStorage.removeItem(k));
    } catch (e) {}

    function isSubFolder() {
        const path = window.location.pathname.replace(/\\/g, '/');
        return /\/(admin|tube|driver)(\/|$)/.test(path);
    }

    function rootPrefix() {
        return isSubFolder() ? '../' : '';
    }

    function isSafeDataMediaUrl(url) {
        return /^data:(image\/(jpeg|png|gif|webp|bmp|avif)|video\/(mp4|webm|quicktime));base64,[a-z0-9+/=\s]+$/i.test(String(url || '').trim());
    }

    function isSafeHttpUrl(rawUrl) {
        try {
            const parsed = new URL(String(rawUrl || '').trim(), window.location.origin);
            return parsed.protocol === 'https:' || parsed.protocol === 'http:';
        } catch (e) {
            return false;
        }
    }

    function sanitizeDriveId(rawId) {
        const clean = String(rawId || '').trim();
        return /^[a-zA-Z0-9_-]{10,120}$/.test(clean) ? clean : '';
    }

    function resolveUrl(relPath) {
        if (!relPath) return '';
        const clean = String(relPath).trim();
        if (/^(javascript|vbscript):/i.test(clean)) return '';
        if (/^data:/i.test(clean)) return isSafeDataMediaUrl(clean) ? clean : '';
        if (/^(https?:|blob:)/i.test(clean)) return clean;
        return rootPrefix() + clean.replace(/^\/+/, '');
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function toJsonText(data) {
        return JSON.stringify(data, null, 2) + '\n';
    }

    async function shortHash(text) {
        const bytes = new TextEncoder().encode(String(text));
        if (window.crypto && window.crypto.subtle) {
            const digest = await window.crypto.subtle.digest('SHA-1', bytes);
            return Array.from(new Uint8Array(digest))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('')
                .slice(0, 8);
        }
        let h = 2166136261;
        for (let i = 0; i < bytes.length; i++) {
            h ^= bytes[i];
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(16).padStart(8, '0');
    }

    async function hashBufferHex(buffer, length = 16) {
        if (window.crypto && window.crypto.subtle) {
            const digest = await window.crypto.subtle.digest('SHA-256', buffer);
            return Array.from(new Uint8Array(digest))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('')
                .slice(0, length);
        }
        return Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
    }

    function safeSet(key, value) {
        try {
            localStorage.setItem(key, value);
            return true;
        } catch (e) {
            try {
                const toEvict = [];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(STORAGE_KEYS.SERIES_PREFIX) && k !== key) {
                        toEvict.push(k);
                    }
                }
                toEvict.forEach(k => localStorage.removeItem(k));
                [STORAGE_KEYS.GD_QUOTA_CACHE, STORAGE_KEYS.DRIVE_CACHE, STORAGE_KEYS.IMAGES_CACHE].forEach(k => {
                    if (k !== key) localStorage.removeItem(k);
                });
                localStorage.setItem(key, value);
                return true;
            } catch (e2) {
                return false;
            }
        }
    }

    function readCacheBox(key) {
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && 'data' in parsed) return parsed;
        } catch (e) {}
        return null;
    }

    function writeCacheBox(key, ver, data, dirty = false) {
        safeSet(key, JSON.stringify({ ver: String(ver || ''), dirty: !!dirty, data }));
    }

    function sessGet(sessKey) {
        try {
            return sessionStorage.getItem(sessKey) || '';
        } catch (e) {
            return '';
        }
    }

    function sessSet(sessKey, value) {
        try {
            if (value) sessionStorage.setItem(sessKey, value);
            else sessionStorage.removeItem(sessKey);
        } catch (e) {}
    }

    async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            return await fetch(url, { ...options, signal: ctrl.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    async function validateUploadFile(file, options = {}) {
        if (!file || typeof file.name !== 'string') {
            return { ok: false, msg: 'Tệp không hợp lệ.' };
        }
        const maxBytes = options.maxBytes || (100 * 1024 * 1024);
        if (file.size <= 0) {
            return { ok: false, msg: 'Tệp rỗng (0 byte).' };
        }
        if (file.size > maxBytes) {
            return { ok: false, msg: `Kích thước tệp vượt quá giới hạn (${Math.round(maxBytes / (1024 * 1024))} MB).` };
        }
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        const blockedExt = ['html', 'htm', 'svg', 'xml', 'xhtml', 'js', 'mjs', 'cjs', 'php', 'phtml', 'exe', 'dll', 'bat', 'cmd', 'sh', 'ps1', 'vbs', 'scr', 'msi', 'jar'];
        if (blockedExt.includes(ext)) {
            return { ok: false, msg: `Định dạng .${ext} bị chặn vì lý do bảo mật.` };
        }
        const allowedExt = options.allowedExt || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'mp4', 'mov', 'webm', 'mkv', 'mp3', 'wav', 'm4a', 'pdf', 'zip', 'rar', '7z', 'txt'];
        if (!allowedExt.includes(ext)) {
            return { ok: false, msg: `Định dạng .${ext} không nằm trong danh sách hỗ trợ.` };
        }

        if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext) && file.slice) {
            try {
                const headerBuf = await file.slice(0, 16).arrayBuffer();
                const b = new Uint8Array(headerBuf);
                const isJpeg = b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
                const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
                const isGif = b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
                const isWebp = b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
                if (!isJpeg && !isPng && !isGif && !isWebp) {
                    return { ok: false, msg: 'Nội dung tệp ảnh không khớp với chữ ký nhị phân (Magic Bytes).' };
                }
            } catch (e) {}
        }
        return { ok: true, ext };
    }

    // Compress images client-side before committing to Git (keeps repo ultra-lean)
    async function compressImage(file, options = {}) {
        const maxDim = options.maxDim || 1080;
        const quality = options.quality || 0.82;
        const preferredType = options.outType || 'image/webp';
        const minSavingsThreshold = options.minBytes || (80 * 1024);

        if (!file || !String(file.type || '').startsWith('image/')) return file;
        if (file.type === 'image/gif' || file.size <= minSavingsThreshold) return file;

        try {
            const bmp = await createImageBitmap(file);
            let w = bmp.width;
            let h = bmp.height;
            const scale = Math.min(1, maxDim / Math.max(w, h));
            w = Math.max(1, Math.round(w * scale));
            h = Math.max(1, Math.round(h * scale));

            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
            if (typeof bmp.close === 'function') bmp.close();

            let blob = await new Promise(resolve => canvas.toBlob(resolve, preferredType, quality));
            if (!blob || blob.type !== preferredType) {
                blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            }
            if (!blob || blob.size >= file.size) return file;

            const base = (file.name || 'image').replace(/\.[a-z0-9]+$/i, '');
            const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
            return new File([blob], `${base}.${ext}`, { type: blob.type, lastModified: Date.now() });
        } catch (e) {
            return file;
        }
    }

    // Prepare a compressed, content-addressed binary file entry for Git commitBatch
    async function prepareGitImageUpload(file, subDir = 'uploads/posters', prefix = 'p', compressOpts = {}) {
        const optimized = await compressImage(file, compressOpts);
        const ext = (optimized.name.split('.').pop() || 'jpg').toLowerCase();
        const buffer = await optimized.arrayBuffer();
        const digest = await hashBufferHex(buffer, 16);
        const relPath = `${subDir.replace(/^\/+|\/+$/g, '')}/${prefix}_${digest}.${ext}`;
        return {
            path: relPath,
            file: optimized,
            size: optimized.size,
            mimeType: optimized.type || file.type || 'image/jpeg',
            gitEntry: {
                path: relPath,
                content: github.arrayBufferToBase64(buffer),
                encoding: 'base64'
            }
        };
    }

    function slugify(str) {
        let s = String(str || '').trim().toLowerCase();
        s = s.replace(/(à|á|ạ|ả|ã|â|ầ|ấ|ậ|ẩ|ẫ|ă|ằ|ắ|ặ|ẳ|ẵ)/g, 'a');
        s = s.replace(/(è|é|ẹ|ẻ|ẽ|ê|ề|ế|ệ|ể|ễ)/g, 'e');
        s = s.replace(/(ì|í|ị|ỉ|ĩ)/g, 'i');
        s = s.replace(/(ò|ó|ọ|ỏ|õ|ô|ồ|ố|ộ|ổ|ỗ|ơ|ờ|ớ|ợ|ở|ỡ)/g, 'o');
        s = s.replace(/(ù|ú|ụ|ủ|ũ|ư|ừ|ứ|ự|ử|ữ)/g, 'u');
        s = s.replace(/(ỳ|ý|ỵ|ỷ|ỹ)/g, 'y');
        s = s.replace(/(đ)/g, 'd');
        s = s.replace(/[^a-z0-9-\s]/g, '');
        s = s.replace(/([\s-]+)/g, '-');
        return s.replace(/^-+|-+$/g, '');
    }

    function getPosterUrl(poster) {
        const p = String(poster || '').trim();
        if (!p) return resolveUrl(FALLBACK_POSTER);
        return resolveUrl(p) || resolveUrl(FALLBACK_POSTER);
    }

    function getFallbackPoster() {
        return resolveUrl(FALLBACK_POSTER);
    }

    function normalizeMovieUrl(rawUrl) {
        let link = String(rawUrl || '').trim();
        if (!link || /^(javascript|vbscript|data):/i.test(link)) return '';
        const clbMatch = link.match(/clbphimxua\.com\/clbpx\.html\?v=([A-Za-z0-9_-]+)/i);
        if (clbMatch) return `https://abysscdn.com/?v=${clbMatch[1]}`;
        const shortMatch = link.match(/short\.icu\/([A-Za-z0-9_-]+)/i);
        if (shortMatch) return `https://abysscdn.com/?v=${shortMatch[1]}`;
        const driveMatch = link.match(/drive\.google\.com\/.*?\/d\/([a-zA-Z0-9_-]+)/i);
        if (driveMatch) return `https://drive.google.com/file/d/${driveMatch[1]}/preview`;
        const okMatch = link.match(/ok\.ru\/video\/(\d+)/i);
        if (okMatch) return `https://ok.ru/videoembed/${okMatch[1]}`;
        const dmMatch = link.match(/(?:(?:www\.|geo\.)?dailymotion\.com\/(?:embed\/video\/|video\/|player(?:\/[a-z0-9]+)?\.html\?video=)|dai\.ly\/)([a-z0-9]+)/i);
        if (dmMatch) return `https://geo.dailymotion.com/player/xtv3w.html?video=${dmMatch[1]}`;
        return isSafeHttpUrl(link) ? link : '';
    }

    function processAndCleanLinks(text) {
        const raw = String(text || '');
        const found = [];
        const hrefRe = /href=["'](.*?)["']/gi;
        let m;
        while ((m = hrefRe.exec(raw)) !== null) {
            if (m[1]) found.push(m[1]);
        }
        const urlRe = /https?:\/\/[^\s<>"']+/gi;
        while ((m = urlRe.exec(raw)) !== null) {
            if (m[0]) found.push(m[0]);
        }

        const unique = [...new Set(found.map(x => x.trim()).filter(Boolean))];
        const clean = [];
        for (const link of unique) {
            const normalized = normalizeMovieUrl(link);
            if (normalized) clean.push(normalized);
        }
        return clean;
    }

    // --- AUTHENTICATION ---
    const auth = {
        getSession() {
            try {
                const raw = localStorage.getItem(STORAGE_KEYS.SESSION);
                if (!raw) return null;
                const data = JSON.parse(raw);
                if (data && data.username) {
                    if (!data.time || (Date.now() - Number(data.time)) > SESSION_TTL_MS) {
                        localStorage.removeItem(STORAGE_KEYS.SESSION);
                        return null;
                    }
                    return data;
                }
            } catch (e) {}
            return null;
        },
        isLoggedIn() {
            return !!this.getSession();
        },
        isAdmin() {
            const s = this.getSession();
            return !!(s && s.role === 'admin');
        },
        setSession(username, role) {
            const payload = { username, role, time: Date.now() };
            localStorage.setItem(STORAGE_KEYS.SESSION, JSON.stringify(payload));
            return payload;
        },
        logout() {
            localStorage.removeItem(STORAGE_KEYS.SESSION);
        },
        getLoginGuard() {
            try {
                return JSON.parse(localStorage.getItem(STORAGE_KEYS.LOGIN_GUARD) || '{"fails":0,"lockUntil":0}');
            } catch (e) {
                return { fails: 0, lockUntil: 0 };
            }
        },
        recordLoginFail() {
            const g = this.getLoginGuard();
            g.fails = (Number(g.fails) || 0) + 1;
            if (g.fails >= LOGIN_MAX_ATTEMPTS) {
                g.lockUntil = Date.now() + LOGIN_LOCKOUT_MS;
                g.fails = 0;
            }
            try {
                localStorage.setItem(STORAGE_KEYS.LOGIN_GUARD, JSON.stringify(g));
            } catch (e) {}
            return g;
        },
        clearLoginGuard() {
            try {
                localStorage.removeItem(STORAGE_KEYS.LOGIN_GUARD);
            } catch (e) {}
        },
        async loadBcrypt() {
            if (window.dcodeIO && window.dcodeIO.bcrypt) return window.dcodeIO.bcrypt;
            return new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = 'https://cdn.jsdelivr.net/npm/bcryptjs@2.4.3/dist/bcrypt.min.js';
                s.crossOrigin = 'anonymous';
                s.onload = () => resolve(window.dcodeIO && window.dcodeIO.bcrypt);
                s.onerror = () => reject(new Error('Không thể tải thư viện xác thực bcryptjs'));
                document.head.appendChild(s);
            });
        },
        async verifyLogin(username, password, requireAdmin = false) {
            const guard = this.getLoginGuard();
            if (guard.lockUntil && Date.now() < guard.lockUntil) {
                const remainSec = Math.ceil((guard.lockUntil - Date.now()) / 1000);
                return { ok: false, msg: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${remainSec} giây.` };
            }

            const users = await db.getUsers();
            const user = users.find(u => String(u.username).toLowerCase() === String(username).trim().toLowerCase());
            if (!user) {
                this.recordLoginFail();
                return { ok: false, msg: 'Sai tài khoản hoặc mật khẩu.' };
            }
            if (requireAdmin && user.role !== 'admin') {
                this.recordLoginFail();
                return { ok: false, msg: 'Tài khoản này không có quyền Quản trị viên!' };
            }
            const bcrypt = await this.loadBcrypt();
            const normalizedHash = String(user.password || '').replace(/^\$2y\$/, '$2a$');
            const matched = bcrypt.compareSync(String(password), normalizedHash);
            if (!matched) {
                this.recordLoginFail();
                return { ok: false, msg: 'Sai tài khoản hoặc mật khẩu.' };
            }
            this.clearLoginGuard();
            this.setSession(user.username, user.role || 'user');
            return { ok: true, user };
        },
        async changePassword(username, currentPassword, newPassword) {
            const users = await db.getUsers();
            const idx = users.findIndex(u => String(u.username).toLowerCase() === String(username).trim().toLowerCase());
            if (idx === -1) {
                return { ok: false, msg: 'Không tìm thấy tài khoản admin.' };
            }
            const bcrypt = await this.loadBcrypt();
            const currentHash = String(users[idx].password || '').replace(/^\$2y\$/, '$2a$');
            if (!bcrypt.compareSync(String(currentPassword), currentHash)) {
                return { ok: false, msg: 'Mật khẩu hiện tại không đúng.' };
            }
            if (bcrypt.compareSync(String(newPassword), currentHash)) {
                return { ok: false, msg: 'Mật khẩu mới không được trùng với mật khẩu hiện tại.' };
            }
            const salt = bcrypt.genSaltSync(10);
            const newHash = bcrypt.hashSync(String(newPassword), salt).replace(/^\$2a\$/, '$2y$');
            users[idx].password = newHash;
            await db.saveUsers(users, `Update password for ${username}`);
            return { ok: true, msg: 'Đã đổi mật khẩu admin thành công.' };
        }
    };

    // --- GITHUB API INTEGRATION (Atomic Git Data Trees API + Contents Fallback) ---
    const github = {
        getConfig() {
            let saved = {};
            try {
                saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.GH_CONFIG) || '{}');
            } catch (e) {}

            // Migrate from v1 config if present
            if (!saved.owner && !saved.token) {
                try {
                    const legacy = JSON.parse(localStorage.getItem('vteen_github_config_v1') || '{}');
                    if (legacy.owner || legacy.token) {
                        saved = {
                            owner: legacy.owner || '',
                            repo: legacy.repo || '',
                            branch: legacy.branch || 'main',
                            token: legacy.token || '',
                            remember: true
                        };
                        localStorage.setItem(STORAGE_KEYS.GH_CONFIG, JSON.stringify(saved));
                        localStorage.removeItem('vteen_github_config_v1');
                    }
                } catch (e) {}
            }

            let autoOwner = 'quyenhan13';
            let autoRepo = 'vteen';
            const host = window.location.hostname;
            if (host.endsWith('.github.io')) {
                autoOwner = host.replace('.github.io', '');
                const parts = window.location.pathname.split('/').filter(Boolean);
                if (parts.length > 0 && !parts[0].endsWith('.html')) {
                    autoRepo = parts[0];
                }
            }

            const remember = saved.remember !== false;
            const token = sessGet(STORAGE_KEYS.GH_TOKEN_SESS) || (remember ? String(saved.token || '') : '');

            return {
                owner: saved.owner || autoOwner,
                repo: saved.repo || autoRepo,
                branch: saved.branch || 'main',
                token: token.trim(),
                remember
            };
        },
        saveConfig(cfg) {
            const remember = cfg.remember !== false;
            const token = String(cfg.token || '').trim();
            sessSet(STORAGE_KEYS.GH_TOKEN_SESS, token);
            try {
                localStorage.setItem(STORAGE_KEYS.GH_CONFIG, JSON.stringify({
                    owner: String(cfg.owner || '').trim(),
                    repo: String(cfg.repo || '').trim(),
                    branch: String(cfg.branch || 'main').trim() || 'main',
                    token: remember ? token : '',
                    remember
                }));
            } catch (e) {}
        },
        isConfigured() {
            const c = this.getConfig();
            return !!(c.owner && c.repo && c.token);
        },
        apiHeaders(c, extra = {}) {
            return {
                'Authorization': `Bearer ${c.token}`,
                'Accept': 'application/vnd.github+json',
                ...extra
            };
        },
        toBase64Utf8(str) {
            const bytes = new TextEncoder().encode(str);
            let binary = '';
            for (let i = 0; i < bytes.length; i++) {
                binary += String.fromCharCode(bytes[i]);
            }
            return btoa(binary);
        },
        arrayBufferToBase64(buffer) {
            const bytes = new Uint8Array(buffer);
            let binary = '';
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        },
        handleAuthFailure(status) {
            if (status === 401 || status === 403) {
                throw new Error('GitHub Token hết hạn hoặc thiếu quyền Contents Read/Write. Vui lòng kiểm tra lại trong Admin.');
            }
        },
        async getFileSha(path) {
            const c = this.getConfig();
            const cleanPath = String(path || '').replace(/^\/+/, '');
            const url = `https://api.github.com/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}/contents/${cleanPath}?ref=${encodeURIComponent(c.branch)}`;
            const res = await fetchWithTimeout(url, {
                headers: this.apiHeaders(c, { 'Accept': 'application/vnd.github.object+json' })
            }, 20000);
            if (res.status === 404) return null;
            this.handleAuthFailure(res.status);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.message || `GitHub API HTTP ${res.status}`);
            }
            const data = await res.json();
            return data.sha || null;
        },
        /**
         * Commits multiple file creations, updates, and deletions atomically in ONE Git commit.
         * Avoids multi-commit GitHub Pages build storms and bypasses the 1MB Contents API ceiling.
         * @param {Array<{path: string, content?: string, encoding?: 'utf-8'|'base64', delete?: boolean}>} changes
         * @param {string} message
         */
        async commitBatch(changes, message = 'Update via VTEEN', retryOnConflict = true) {
            if (!this.isConfigured()) {
                return { synced: false, reason: 'not_configured' };
            }
            if (!Array.isArray(changes) || changes.length === 0) {
                return { synced: true, unchanged: true };
            }

            const c = this.getConfig();
            const repoBase = `https://api.github.com/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;

            // Deduplicate changes by path (last write wins)
            const deduped = new Map();
            for (const item of changes) {
                if (!item || !item.path) continue;
                deduped.set(String(item.path).replace(/^\/+/, ''), item);
            }

            // 1. Fetch branch HEAD commit SHA
            const refRes = await fetchWithTimeout(`${repoBase}/git/ref/heads/${encodeURIComponent(c.branch)}`, {
                headers: this.apiHeaders(c),
                cache: 'no-store'
            }, 20000);
            this.handleAuthFailure(refRes.status);
            if (!refRes.ok) {
                const err = await refRes.json().catch(() => ({}));
                throw new Error(err.message || `Không đọc được nhánh ${c.branch} (${refRes.status})`);
            }
            const refData = await refRes.json();
            const headCommitSha = refData.object && refData.object.sha;

            // 2. Fetch base tree SHA of HEAD commit
            const commitRes = await fetchWithTimeout(`${repoBase}/git/commits/${headCommitSha}`, {
                headers: this.apiHeaders(c),
                cache: 'no-store'
            }, 20000);
            if (!commitRes.ok) {
                throw new Error(`Không đọc được Git commit tree (${commitRes.status})`);
            }
            const commitData = await commitRes.json();
            const baseTreeSha = commitData.tree && commitData.tree.sha;

            // 3. Build tree entries (create blobs for base64 binaries; verify existence before delete)
            const treeEntries = [];
            for (const [cleanPath, item] of deduped.entries()) {
                if (item.delete) {
                    const existingSha = await this.getFileSha(cleanPath);
                    if (existingSha) {
                        treeEntries.push({ path: cleanPath, mode: '100644', type: 'blob', sha: null });
                    }
                    continue;
                }

                if (item.encoding === 'base64') {
                    const blobRes = await fetchWithTimeout(`${repoBase}/git/blobs`, {
                        method: 'POST',
                        headers: this.apiHeaders(c, { 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ content: item.content, encoding: 'base64' })
                    }, 45000);
                    this.handleAuthFailure(blobRes.status);
                    if (!blobRes.ok) {
                        const err = await blobRes.json().catch(() => ({}));
                        throw new Error(err.message || `Lỗi tạo Git blob cho ${cleanPath}`);
                    }
                    const blobData = await blobRes.json();
                    treeEntries.push({ path: cleanPath, mode: '100644', type: 'blob', sha: blobData.sha });
                } else {
                    treeEntries.push({
                        path: cleanPath,
                        mode: '100644',
                        type: 'blob',
                        content: String(item.content ?? '')
                    });
                }
            }

            if (treeEntries.length === 0) {
                return { synced: true, unchanged: true, sha: headCommitSha };
            }

            // 4. Create new Git Tree
            const treeRes = await fetchWithTimeout(`${repoBase}/git/trees`, {
                method: 'POST',
                headers: this.apiHeaders(c, { 'Content-Type': 'application/json' }),
                body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries })
            }, 30000);
            if (!treeRes.ok) {
                const err = await treeRes.json().catch(() => ({}));
                throw new Error(err.message || `Lỗi tạo Git tree (${treeRes.status})`);
            }
            const treeData = await treeRes.json();

            // Skip empty commits if tree hash is identical to HEAD
            if (treeData.sha === baseTreeSha) {
                return { synced: true, unchanged: true, sha: headCommitSha };
            }

            // 5. Create Commit
            const newCommitRes = await fetchWithTimeout(`${repoBase}/git/commits`, {
                method: 'POST',
                headers: this.apiHeaders(c, { 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                    message: message || 'Update via VTEEN',
                    tree: treeData.sha,
                    parents: [headCommitSha]
                })
            }, 25000);
            if (!newCommitRes.ok) {
                const err = await newCommitRes.json().catch(() => ({}));
                throw new Error(err.message || `Lỗi tạo Git commit (${newCommitRes.status})`);
            }
            const newCommitData = await newCommitRes.json();

            // 6. Fast-forward branch ref
            const patchRes = await fetchWithTimeout(`${repoBase}/git/refs/heads/${encodeURIComponent(c.branch)}`, {
                method: 'PATCH',
                headers: this.apiHeaders(c, { 'Content-Type': 'application/json' }),
                body: JSON.stringify({ sha: newCommitData.sha, force: false })
            }, 20000);

            if ((patchRes.status === 422 || patchRes.status === 409) && retryOnConflict) {
                await new Promise(r => setTimeout(r, 350));
                return this.commitBatch(changes, message, false);
            }
            if (!patchRes.ok) {
                const err = await patchRes.json().catch(() => ({}));
                throw new Error(err.message || `Lỗi cập nhật nhánh Git (${patchRes.status})`);
            }
            return { synced: true, sha: newCommitData.sha };
        },
        async putContent(path, base64Content, message) {
            return this.commitBatch([{ path, content: base64Content, encoding: 'base64' }], message);
        },
        async deleteContent(path, message) {
            return this.commitBatch([{ path, delete: true }], message || `Delete ${path}`);
        },
        async saveJsonFile(path, data, message) {
            return this.commitBatch([{ path, content: toJsonText(data), encoding: 'utf-8' }], message);
        },
        async uploadFile(path, file, message) {
            const buffer = await file.arrayBuffer();
            const b64 = this.arrayBufferToBase64(buffer);
            return this.commitBatch([{ path, content: b64, encoding: 'base64' }], message);
        }
    };

    // --- VERSIONING & SHARDED DATABASE LAYER ---
    let memoryVersion = null;
    let versionFetchedAt = 0;
    let memoryCatalog = null;
    const memorySeries = new Map();
    let memoryImages = null;
    let memoryDrive = null;
    let memoryPosters = null;
    let memoryUsers = null;
    let localIdCounter = 0;

    async function fetchJson(relPath, versionTag = '', fallback = []) {
        try {
            const baseUrl = resolveUrl(relPath);
            const sep = baseUrl.includes('?') ? '&' : '?';
            const vParam = versionTag ? `v=${encodeURIComponent(versionTag)}` : `t=${Date.now()}`;
            const fetchOpts = versionTag ? {} : { cache: 'no-store' };
            const res = await fetchWithTimeout(`${baseUrl}${sep}${vParam}`, fetchOpts, 15000);
            if (!res.ok) return fallback;
            return await res.json();
        } catch (e) {
            return fallback;
        }
    }

    async function getDataVersion(forceRefresh = false) {
        if (!forceRefresh && memoryVersion && (Date.now() - versionFetchedAt) < VERSION_TTL_MS) {
            return memoryVersion;
        }
        try {
            const bucket = Math.floor(Date.now() / 30000);
            const res = await fetchWithTimeout(`${resolveUrl('data/version.json')}?t=${bucket}`, { cache: 'no-store' }, 8000);
            if (res.ok) {
                const parsed = await res.json();
                if (parsed && typeof parsed === 'object') {
                    memoryVersion = {
                        schema: 2,
                        max_id: Number(parsed.max_id) || 2500,
                        catalog: String(parsed.catalog || ''),
                        images: String(parsed.images || ''),
                        drive: String(parsed.drive || ''),
                        posters: String(parsed.posters || ''),
                        series: parsed.series && typeof parsed.series === 'object' ? parsed.series : {}
                    };
                    versionFetchedAt = Date.now();
                    if (memoryVersion.max_id > localIdCounter) localIdCounter = memoryVersion.max_id;
                    safeSet(STORAGE_KEYS.VERSION_CACHE, JSON.stringify(memoryVersion));
                    return memoryVersion;
                }
            }
        } catch (e) {}

        if (!memoryVersion) {
            try {
                memoryVersion = JSON.parse(localStorage.getItem(STORAGE_KEYS.VERSION_CACHE) || 'null');
            } catch (e) {}
        }
        if (!memoryVersion) {
            memoryVersion = { schema: 2, max_id: 2500, catalog: '', images: '', drive: '', posters: '', series: {} };
        }
        if (memoryVersion.max_id > localIdCounter) localIdCounter = memoryVersion.max_id;
        return memoryVersion;
    }

    function persistVersionState(verObj) {
        memoryVersion = verObj;
        versionFetchedAt = Date.now();
        if ((Number(verObj.max_id) || 0) > localIdCounter) {
            localIdCounter = Number(verObj.max_id);
        }
        safeSet(STORAGE_KEYS.VERSION_CACHE, JSON.stringify(verObj));
    }

    const db = {
        async nextEpisodeId() {
            const ver = await getDataVersion();
            localIdCounter = Math.max(localIdCounter, Number(ver.max_id) || 2500) + 1;
            ver.max_id = localIdCounter;
            return localIdCounter;
        },

        async getCatalog() {
            if (memoryCatalog) return memoryCatalog;
            const ver = await getDataVersion();
            const box = readCacheBox(STORAGE_KEYS.CATALOG_CACHE);
            if (box && Array.isArray(box.data) && (box.dirty || (ver.catalog && box.ver === ver.catalog))) {
                memoryCatalog = box.data;
                return memoryCatalog;
            }
            const fresh = await fetchJson('data/catalog.json', ver.catalog, null);
            if (Array.isArray(fresh)) {
                memoryCatalog = fresh;
                writeCacheBox(STORAGE_KEYS.CATALOG_CACHE, ver.catalog, fresh, false);
                return memoryCatalog;
            }
            memoryCatalog = (box && Array.isArray(box.data)) ? box.data : [];
            return memoryCatalog;
        },

        async getGroupedMovies(searchQuery = '') {
            const catalog = await this.getCatalog();
            const q = String(searchQuery || '').trim().toLowerCase();
            if (!q) return catalog;
            return catalog.filter(item =>
                String(item.display_name || '').toLowerCase().includes(q) ||
                String(item.slug || '').toLowerCase().includes(q)
            );
        },

        async getSeries(slug) {
            const cleanSlug = String(slug || '').trim();
            if (!cleanSlug) return null;
            if (memorySeries.has(cleanSlug)) return memorySeries.get(cleanSlug);

            const ver = await getDataVersion();
            const expectedHash = (ver.series && ver.series[cleanSlug]) || '';
            const cacheKey = STORAGE_KEYS.SERIES_PREFIX + cleanSlug;
            const box = readCacheBox(cacheKey);

            if (box && box.data && (box.dirty || (expectedHash && box.ver === expectedHash))) {
                memorySeries.set(cleanSlug, box.data);
                return box.data;
            }

            const fresh = await fetchJson(`data/series/${encodeURIComponent(cleanSlug)}.json`, expectedHash, null);
            if (fresh && fresh.slug) {
                memorySeries.set(cleanSlug, fresh);
                writeCacheBox(cacheKey, expectedHash, fresh, false);
                return fresh;
            }
            if (box && box.data) {
                memorySeries.set(cleanSlug, box.data);
                return box.data;
            }
            return null;
        },

        async getSeriesByName(seriesName) {
            const target = String(seriesName || '').trim();
            if (!target) return null;
            const catalog = await this.getCatalog();
            const found = catalog.find(c =>
                c.display_name === target ||
                c.display_name.toLowerCase() === target.toLowerCase() ||
                c.slug === target
            );
            const slug = found ? found.slug : slugify(target);
            return this.getSeries(slug);
        },

        /**
         * Saves a single series shard + updates catalog.json + updates version.json
         * + optional binary poster upload in ONE single atomic Git commit.
         */
        async saveSeries(seriesData, commitMsg = '', extraGitEntries = []) {
            const ver = await getDataVersion();
            const catalog = [...(await this.getCatalog())];

            const seriesName = String(seriesData.series_name || seriesData.display_name || '').trim();
            const slug = String(seriesData.slug || slugify(seriesName)).trim();
            if (!slug || !seriesName) {
                throw new Error('Thiếu tên bộ phim hoặc đường dẫn slug.');
            }

            let maxId = Math.max(localIdCounter, Number(ver.max_id) || 2500);
            const rawEps = Array.isArray(seriesData.episodes) ? seriesData.episodes : [];
            const normalizedEps = rawEps.map((ep, idx) => {
                let id = Number(ep.id) || 0;
                if (!id) {
                    maxId += 1;
                    id = maxId;
                } else if (id > maxId) {
                    maxId = id;
                }
                const epNum = parseInt(ep.episode, 10) || (idx + 1);
                return {
                    id,
                    episode: epNum,
                    title: String(ep.title || `${seriesName} - Tập ${epNum}`).trim(),
                    embed_link: normalizeMovieUrl(ep.embed_link) || String(ep.embed_link || '').trim(),
                    embed_link_2: normalizeMovieUrl(ep.embed_link_2) || String(ep.embed_link_2 || '').trim()
                };
            }).sort((a, b) => a.episode - b.episode || a.id - b.id);

            const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
            const cleanSeries = {
                slug,
                series_name: seriesName,
                poster: String(seriesData.poster || '').trim(),
                type: String(seriesData.type || 'series').trim() || 'series',
                description: String(seriesData.description || '').trim(),
                updated_at: nowStr,
                episodes: normalizedEps
            };

            const latestEp = normalizedEps.reduce((m, e) => Math.max(m, e.episode), 0) || 1;
            const catItem = {
                slug,
                display_name: seriesName,
                poster: cleanSeries.poster,
                type: cleanSeries.type,
                total_eps: normalizedEps.length,
                latest_ep: latestEp,
                updated_at: cleanSeries.updated_at
            };

            const existingIdx = catalog.findIndex(c => c.slug === slug);
            if (existingIdx >= 0) catalog[existingIdx] = catItem;
            else catalog.push(catItem);
            catalog.sort((a, b) => a.display_name.localeCompare(b.display_name, 'vi'));

            const seriesText = toJsonText(cleanSeries);
            const catalogText = toJsonText(catalog);
            const seriesHash = await shortHash(seriesText);
            const catalogHash = await shortHash(catalogText);

            const nextVer = {
                ...ver,
                max_id: maxId,
                catalog: catalogHash,
                series: { ...(ver.series || {}), [slug]: seriesHash }
            };
            const versionText = toJsonText(nextVer);

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch([
                    ...extraGitEntries,
                    { path: `data/series/${slug}.json`, content: seriesText },
                    { path: 'data/catalog.json', content: catalogText },
                    { path: 'data/version.json', content: versionText }
                ], commitMsg || `Update series ${seriesName}`);
            }

            const dirty = !out.synced;
            memoryCatalog = catalog;
            memorySeries.set(slug, cleanSeries);
            writeCacheBox(STORAGE_KEYS.CATALOG_CACHE, catalogHash, catalog, dirty);
            writeCacheBox(STORAGE_KEYS.SERIES_PREFIX + slug, seriesHash, cleanSeries, dirty);
            persistVersionState(nextVer);
            return { ...out, series: cleanSeries };
        },

        async renameSeries(oldSlug, newSeriesName, commitMsg = '') {
            const cleanNewName = String(newSeriesName || '').trim();
            if (!cleanNewName) throw new Error('Tên bộ phim mới không hợp lệ.');

            const current = await this.getSeries(oldSlug);
            if (!current) throw new Error('Không tìm thấy dữ liệu bộ phim cần đổi tên.');

            const ver = await getDataVersion();
            let catalog = [...(await this.getCatalog())];
            let newSlug = slugify(cleanNewName) || oldSlug;
            if (newSlug !== oldSlug && catalog.some(c => c.slug === newSlug)) {
                newSlug = `${newSlug}-${Date.now().toString(36).slice(-4)}`;
            }

            const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
            const updatedSeries = {
                ...current,
                slug: newSlug,
                series_name: cleanNewName,
                updated_at: nowStr
            };

            const latestEp = updatedSeries.episodes.reduce((m, e) => Math.max(m, parseInt(e.episode, 10) || 1), 0) || 1;
            catalog = catalog.filter(c => c.slug !== oldSlug && c.slug !== newSlug);
            catalog.push({
                slug: newSlug,
                display_name: cleanNewName,
                poster: updatedSeries.poster,
                type: updatedSeries.type || 'series',
                total_eps: updatedSeries.episodes.length,
                latest_ep: latestEp,
                updated_at: nowStr
            });
            catalog.sort((a, b) => a.display_name.localeCompare(b.display_name, 'vi'));

            const seriesText = toJsonText(updatedSeries);
            const catalogText = toJsonText(catalog);
            const seriesHash = await shortHash(seriesText);
            const catalogHash = await shortHash(catalogText);

            const nextSeriesHashes = { ...(ver.series || {}) };
            if (newSlug !== oldSlug) delete nextSeriesHashes[oldSlug];
            nextSeriesHashes[newSlug] = seriesHash;

            const nextVer = { ...ver, catalog: catalogHash, series: nextSeriesHashes };
            const versionText = toJsonText(nextVer);

            const batch = [
                { path: `data/series/${newSlug}.json`, content: seriesText },
                { path: 'data/catalog.json', content: catalogText },
                { path: 'data/version.json', content: versionText }
            ];
            if (newSlug !== oldSlug) {
                batch.push({ path: `data/series/${oldSlug}.json`, delete: true });
            }

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch(batch, commitMsg || `Rename series ${oldSlug} -> ${newSlug}`);
            }

            const dirty = !out.synced;
            if (newSlug !== oldSlug) {
                memorySeries.delete(oldSlug);
                localStorage.removeItem(STORAGE_KEYS.SERIES_PREFIX + oldSlug);
            }
            memoryCatalog = catalog;
            memorySeries.set(newSlug, updatedSeries);
            writeCacheBox(STORAGE_KEYS.CATALOG_CACHE, catalogHash, catalog, dirty);
            writeCacheBox(STORAGE_KEYS.SERIES_PREFIX + newSlug, seriesHash, updatedSeries, dirty);
            persistVersionState(nextVer);
            return { ...out, slug: newSlug, series: updatedSeries };
        },

        async deleteSeries(slug, commitMsg = '') {
            const cleanSlug = String(slug || '').trim();
            if (!cleanSlug) return { synced: false };

            const ver = await getDataVersion();
            const catalog = (await this.getCatalog()).filter(c => c.slug !== cleanSlug);
            const catalogText = toJsonText(catalog);
            const catalogHash = await shortHash(catalogText);

            const nextSeriesHashes = { ...(ver.series || {}) };
            delete nextSeriesHashes[cleanSlug];
            const nextVer = { ...ver, catalog: catalogHash, series: nextSeriesHashes };
            const versionText = toJsonText(nextVer);

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch([
                    { path: `data/series/${cleanSlug}.json`, delete: true },
                    { path: 'data/catalog.json', content: catalogText },
                    { path: 'data/version.json', content: versionText }
                ], commitMsg || `Delete series ${cleanSlug}`);
            }

            const dirty = !out.synced;
            memoryCatalog = catalog;
            memorySeries.delete(cleanSlug);
            localStorage.removeItem(STORAGE_KEYS.SERIES_PREFIX + cleanSlug);
            writeCacheBox(STORAGE_KEYS.CATALOG_CACHE, catalogHash, catalog, dirty);
            persistVersionState(nextVer);
            return out;
        },

        async findEpisodeById(episodeId, slugHint = '') {
            const targetId = Number(episodeId);
            if (!targetId) return null;

            if (slugHint) {
                const hinted = await this.getSeries(slugHint);
                if (hinted && Array.isArray(hinted.episodes)) {
                    const ep = hinted.episodes.find(e => Number(e.id) === targetId);
                    if (ep) return { series: hinted, episode: ep };
                }
            }

            const catalog = await this.getCatalog();
            const shards = await Promise.all(catalog.map(c => this.getSeries(c.slug)));
            for (const s of shards) {
                if (!s || !Array.isArray(s.episodes)) continue;
                const ep = s.episodes.find(e => Number(e.id) === targetId);
                if (ep) return { series: s, episode: ep };
            }
            return null;
        },

        // Full flattened array (used only for full backup export or legacy batch operations)
        async getMovies() {
            const catalog = await this.getCatalog();
            const shards = await Promise.all(catalog.map(c => this.getSeries(c.slug)));
            const rows = [];
            for (const s of shards) {
                if (!s || !Array.isArray(s.episodes)) continue;
                for (const ep of s.episodes) {
                    rows.push({
                        id: ep.id,
                        title: ep.title,
                        episode: ep.episode,
                        total_episodes: s.episodes.length,
                        embed_link: ep.embed_link || '',
                        embed_link_2: ep.embed_link_2 || '',
                        poster: s.poster || '',
                        type: s.type || 'series',
                        series_name: s.series_name,
                        slug: s.slug,
                        description: s.description || '',
                        added_at: s.updated_at || ''
                    });
                }
            }
            return rows;
        },

        async getImages() {
            if (memoryImages) return memoryImages;
            const ver = await getDataVersion();
            const box = readCacheBox(STORAGE_KEYS.IMAGES_CACHE);
            if (box && Array.isArray(box.data) && (box.dirty || (ver.images && box.ver === ver.images))) {
                memoryImages = box.data;
                return memoryImages;
            }
            const fresh = await fetchJson('data/images.json', ver.images, null);
            if (Array.isArray(fresh)) {
                memoryImages = fresh;
                writeCacheBox(STORAGE_KEYS.IMAGES_CACHE, ver.images, fresh, false);
                return memoryImages;
            }
            memoryImages = (box && Array.isArray(box.data)) ? box.data : [];
            return memoryImages;
        },

        async saveImages(images, commitMsg = 'Update images.json via VTEEN', extraGitEntries = []) {
            const ver = await getDataVersion();
            const imagesText = toJsonText(images);
            const imagesHash = await shortHash(imagesText);
            const nextVer = { ...ver, images: imagesHash };
            const versionText = toJsonText(nextVer);

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch([
                    ...extraGitEntries,
                    { path: 'data/images.json', content: imagesText },
                    { path: 'data/version.json', content: versionText }
                ], commitMsg);
            }

            memoryImages = images;
            writeCacheBox(STORAGE_KEYS.IMAGES_CACHE, imagesHash, images, !out.synced);
            persistVersionState(nextVer);
            return out;
        },

        async getDriveFiles() {
            if (memoryDrive) return memoryDrive;
            const ver = await getDataVersion();
            const box = readCacheBox(STORAGE_KEYS.DRIVE_CACHE);
            if (box && Array.isArray(box.data) && (box.dirty || (ver.drive && box.ver === ver.drive))) {
                memoryDrive = box.data;
                return memoryDrive;
            }
            const fresh = await fetchJson('data/drive.json', ver.drive, null);
            if (Array.isArray(fresh)) {
                memoryDrive = fresh;
                writeCacheBox(STORAGE_KEYS.DRIVE_CACHE, ver.drive, fresh, false);
                return memoryDrive;
            }
            memoryDrive = (box && Array.isArray(box.data)) ? box.data : [];
            return memoryDrive;
        },

        async saveDriveFiles(files, commitMsg = 'Update drive.json via VTEEN Drive', extraGitEntries = []) {
            const ver = await getDataVersion();
            const payload = Array.isArray(files) ? files.slice(0, 200) : [];
            const driveText = toJsonText(payload);
            const driveHash = await shortHash(driveText);
            const nextVer = { ...ver, drive: driveHash };
            const versionText = toJsonText(nextVer);

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch([
                    ...extraGitEntries,
                    { path: 'data/drive.json', content: driveText },
                    { path: 'data/version.json', content: versionText }
                ], commitMsg);
            }

            memoryDrive = payload;
            writeCacheBox(STORAGE_KEYS.DRIVE_CACHE, driveHash, payload, !out.synced);
            persistVersionState(nextVer);
            return out;
        },

        /**
         * Saves both images.json + drive.json + optional binary file in ONE single Git commit.
         */
        async saveMediaAndDrive({ images, driveFiles, gitEntry }, commitMsg = 'Upload media via VTEEN') {
            const ver = await getDataVersion();
            const drivePayload = Array.isArray(driveFiles) ? driveFiles.slice(0, 200) : [];
            const imagesText = toJsonText(images);
            const driveText = toJsonText(drivePayload);
            const imagesHash = await shortHash(imagesText);
            const driveHash = await shortHash(driveText);
            const nextVer = { ...ver, images: imagesHash, drive: driveHash };
            const versionText = toJsonText(nextVer);

            const batch = [
                { path: 'data/images.json', content: imagesText },
                { path: 'data/drive.json', content: driveText },
                { path: 'data/version.json', content: versionText }
            ];
            if (gitEntry) batch.unshift(gitEntry);

            let out = { synced: false };
            if (github.isConfigured()) {
                out = await github.commitBatch(batch, commitMsg);
            }

            const dirty = !out.synced;
            memoryImages = images;
            memoryDrive = drivePayload;
            writeCacheBox(STORAGE_KEYS.IMAGES_CACHE, imagesHash, images, dirty);
            writeCacheBox(STORAGE_KEYS.DRIVE_CACHE, driveHash, drivePayload, dirty);
            persistVersionState(nextVer);
            return out;
        },

        async getPosters() {
            if (memoryPosters) return memoryPosters;
            const ver = await getDataVersion();
            memoryPosters = await fetchJson('data/posters.json', ver.posters, [FALLBACK_POSTER]);
            return memoryPosters;
        },

        async getUsers() {
            if (memoryUsers) return memoryUsers;
            const localRaw = localStorage.getItem(STORAGE_KEYS.USERS_CACHE);
            if (localRaw) {
                try {
                    const parsed = JSON.parse(localRaw);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        memoryUsers = parsed;
                        return memoryUsers;
                    }
                } catch (e) {}
            }
            memoryUsers = await fetchJson('data/users.json', '', []);
            return memoryUsers;
        },

        async saveUsers(users, commitMsg = 'Update users.json via VTEEN Admin') {
            memoryUsers = users;
            safeSet(STORAGE_KEYS.USERS_CACHE, JSON.stringify(users));
            if (github.isConfigured()) {
                return await github.saveJsonFile('data/users.json', users, commitMsg);
            }
            return { synced: false };
        },

        async getYouTubeDefault() {
            return await fetchJson('data/youtube_default.json', 'v2', []);
        },

        clearLocalOverrides() {
            try {
                const keysToDelete = [
                    STORAGE_KEYS.CATALOG_CACHE,
                    STORAGE_KEYS.IMAGES_CACHE,
                    STORAGE_KEYS.DRIVE_CACHE,
                    STORAGE_KEYS.USERS_CACHE,
                    STORAGE_KEYS.VERSION_CACHE
                ];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith(STORAGE_KEYS.SERIES_PREFIX)) keysToDelete.push(k);
                }
                keysToDelete.forEach(k => localStorage.removeItem(k));
            } catch (e) {}
            memoryVersion = null;
            memoryCatalog = null;
            memorySeries.clear();
            memoryImages = null;
            memoryDrive = null;
            memoryUsers = null;
        }
    };

    // --- GOOGLE DRIVE 15GB LIVE INTEGRATION (Apps Script Bridge + OAuth2 API v3) ---
    let memoryDriveConfig = null;
    let cachedOAuthToken = { token: '', expiresAt: 0 };

    const gdrive = {
        getConfig() {
            let local = {};
            try {
                local = JSON.parse(localStorage.getItem(STORAGE_KEYS.GD_CONFIG) || '{}');
            } catch (e) {}
            const base = memoryDriveConfig || {};
            let clientSecret = sessGet(STORAGE_KEYS.GD_SECRET) || String(local.clientSecret || '');
            let refreshToken = sessGet(STORAGE_KEYS.GD_SECRET + '_rt') || String(local.refreshToken || '');

            return {
                scriptUrl: String(local.scriptUrl || base.scriptUrl || '').trim(),
                folderId: String(local.folderId || base.folderId || '').trim(),
                clientId: String(local.clientId || '').trim(),
                clientSecret: clientSecret.trim(),
                refreshToken: refreshToken.trim(),
                accountKey: String(local.accountKey || base.accountKey || 'drive1').trim() || 'drive1'
            };
        },
        async loadRemoteConfig() {
            if (!memoryDriveConfig) {
                memoryDriveConfig = await fetchJson('data/drive_config.json', '', {});
            }
            return this.getConfig();
        },
        async saveConfig(cfg) {
            const remember = cfg.remember !== false;
            const secret = String(cfg.clientSecret || '').trim();
            const rt = String(cfg.refreshToken || '').trim();
            sessSet(STORAGE_KEYS.GD_SECRET, secret);
            sessSet(STORAGE_KEYS.GD_SECRET + '_rt', rt);

            const clean = {
                scriptUrl: String(cfg.scriptUrl || '').trim(),
                folderId: String(cfg.folderId || '').trim(),
                clientId: String(cfg.clientId || '').trim(),
                clientSecret: remember ? secret : '',
                refreshToken: remember ? rt : '',
                accountKey: String(cfg.accountKey || 'drive1').trim() || 'drive1'
            };
            safeSet(STORAGE_KEYS.GD_CONFIG, JSON.stringify(clean));
            localStorage.removeItem(STORAGE_KEYS.GD_QUOTA_CACHE);
            cachedOAuthToken = { token: '', expiresAt: 0 };
            memoryDriveConfig = {
                scriptUrl: clean.scriptUrl,
                folderId: clean.folderId,
                accountKey: clean.accountKey
            };
            if (github.isConfigured()) {
                try {
                    await github.saveJsonFile('data/drive_config.json', memoryDriveConfig, 'Update Google Drive bridge config');
                } catch (e) {}
            }
            return clean;
        },
        isConfigured() {
            const c = this.getConfig();
            const hasScript = /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec/i.test(c.scriptUrl);
            const hasOAuth = !!(c.clientId && c.clientSecret && c.refreshToken);
            return hasScript || hasOAuth;
        },
        getMode() {
            const c = this.getConfig();
            if (/^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec/i.test(c.scriptUrl)) return 'apps_script';
            if (c.clientId && c.clientSecret && c.refreshToken) return 'oauth';
            return 'none';
        },
        async getOAuthAccessToken() {
            if (cachedOAuthToken.token && Date.now() < cachedOAuthToken.expiresAt) {
                return cachedOAuthToken.token;
            }
            const c = this.getConfig();
            if (!c.clientId || !c.clientSecret || !c.refreshToken) {
                throw new Error('Chưa cấu hình Google OAuth2 (Client ID / Secret / Refresh Token).');
            }
            const body = new URLSearchParams({
                client_id: c.clientId,
                client_secret: c.clientSecret,
                refresh_token: c.refreshToken,
                grant_type: 'refresh_token'
            });
            const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            }, 20000);
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.access_token) {
                throw new Error(data.error_description || data.error || `OAuth HTTP ${res.status}`);
            }
            cachedOAuthToken = {
                token: data.access_token,
                expiresAt: Date.now() + ((Number(data.expires_in) || 3500) - 60) * 1000
            };
            return cachedOAuthToken.token;
        },
        async getQuota(forceRefresh = false) {
            await this.loadRemoteConfig();
            if (!this.isConfigured()) return null;

            if (!forceRefresh) {
                try {
                    const cached = JSON.parse(localStorage.getItem(STORAGE_KEYS.GD_QUOTA_CACHE) || 'null');
                    if (cached && cached.savedAt && (Date.now() - cached.savedAt) < 120000) {
                        return cached;
                    }
                } catch (e) {}
            }

            const mode = this.getMode();
            const c = this.getConfig();
            let usage = 0;
            let limit = 15 * 1024 * 1024 * 1024;

            if (mode === 'apps_script') {
                const sep = c.scriptUrl.includes('?') ? '&' : '?';
                const res = await fetchWithTimeout(`${c.scriptUrl}${sep}action=quota&t=${Date.now()}`, { cache: 'no-store' }, 20000);
                const data = await res.json();
                if (data.status !== 'success') {
                    throw new Error(data.message || 'Không lấy được dung lượng từ Google Apps Script');
                }
                usage = Number(data.usage) || 0;
                limit = Number(data.limit) || limit;
            } else if (mode === 'oauth') {
                const token = await this.getOAuthAccessToken();
                const res = await fetchWithTimeout('https://www.googleapis.com/drive/v3/about?fields=storageQuota,user', {
                    headers: { 'Authorization': `Bearer ${token}` }
                }, 20000);
                const data = await res.json();
                if (!res.ok || !data.storageQuota) {
                    throw new Error((data.error && data.error.message) || 'Không lấy được storageQuota từ Google Drive');
                }
                usage = Number(data.storageQuota.usage) || 0;
                limit = Number(data.storageQuota.limit) || limit;
            }

            const quotaObj = {
                usage,
                limit,
                percent: limit > 0 ? Math.min(100, Number(((usage / limit) * 100).toFixed(2))) : 0,
                savedAt: Date.now()
            };
            safeSet(STORAGE_KEYS.GD_QUOTA_CACHE, JSON.stringify(quotaObj));
            return quotaObj;
        },
        async syncLiveFiles(existingFiles = []) {
            await this.loadRemoteConfig();
            if (!this.isConfigured()) return { files: existingFiles, quota: null };
            const mode = this.getMode();
            const c = this.getConfig();
            let remoteList = [];
            let quotaObj = null;

            if (mode === 'apps_script') {
                const sep = c.scriptUrl.includes('?') ? '&' : '?';
                const res = await fetchWithTimeout(`${c.scriptUrl}${sep}action=list&t=${Date.now()}`, { cache: 'no-store' }, 25000);
                const data = await res.json();
                if (data.status === 'success') {
                    const usage = Number(data.usage) || 0;
                    const limit = Number(data.limit) || (15 * 1024 * 1024 * 1024);
                    quotaObj = {
                        usage,
                        limit,
                        percent: limit > 0 ? Math.min(100, Number(((usage / limit) * 100).toFixed(2))) : 0,
                        savedAt: Date.now()
                    };
                    safeSet(STORAGE_KEYS.GD_QUOTA_CACHE, JSON.stringify(quotaObj));
                    remoteList = Array.isArray(data.files) ? data.files : [];
                }
            } else if (mode === 'oauth') {
                const token = await this.getOAuthAccessToken();
                quotaObj = await this.getQuota(true).catch(() => null);
                const q = c.folderId
                    ? `'${c.folderId.replace(/'/g, '')}' in parents and trashed = false`
                    : `trashed = false and mimeType != 'application/vnd.google-apps.folder'`;
                const res = await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=100&fields=files(id,name,mimeType,size,createdTime)`, {
                    headers: { 'Authorization': `Bearer ${token}` }
                }, 25000);
                const data = await res.json().catch(() => ({}));
                if (res.ok && Array.isArray(data.files)) {
                    remoteList = data.files.map(f => ({
                        drive_id: f.id,
                        file_name: f.name,
                        mime_type: f.mimeType,
                        file_size: Number(f.size) || 0,
                        created_at: (f.createdTime || '').slice(0, 19).replace('T', ' ')
                    }));
                }
            }

            if (!remoteList.length) {
                return { files: existingFiles, quota: quotaObj };
            }

            const byDriveId = new Map();
            existingFiles.forEach(item => {
                if (item.drive_id) byDriveId.set(String(item.drive_id), item);
            });

            let changed = false;
            const merged = [...existingFiles];
            for (const rf of remoteList) {
                const cleanId = sanitizeDriveId(rf.drive_id);
                if (!cleanId) continue;
                const existing = byDriveId.get(cleanId);
                if (existing) {
                    if (!existing.file_size && rf.file_size) {
                        existing.file_size = Number(rf.file_size);
                        changed = true;
                    }
                    if ((!existing.file_name || existing.file_name.startsWith('Drive_')) && rf.file_name) {
                        existing.file_name = rf.file_name;
                        changed = true;
                    }
                } else {
                    changed = true;
                    merged.unshift({
                        id: Date.now() + Math.floor(Math.random() * 1000),
                        short_code: cleanId.slice(0, 12).toLowerCase(),
                        drive_id: cleanId,
                        account_key: c.accountKey || 'drive1',
                        file_name: rf.file_name || `Drive_${cleanId.slice(0, 8)}`,
                        file_path: '',
                        mime_type: rf.mime_type || 'application/octet-stream',
                        file_size: Number(rf.file_size) || 0,
                        created_at: rf.created_at || new Date().toISOString().slice(0, 19).replace('T', ' ')
                    });
                }
            }

            if (changed) {
                await db.saveDriveFiles(merged, 'Sync Google Drive files');
            }
            return { files: merged, quota: quotaObj };
        },
        async uploadFile(file, customName = '') {
            await this.loadRemoteConfig();
            if (!this.isConfigured()) {
                throw new Error('Chưa kết nối Google Drive.');
            }
            const fileName = (customName || file.name || `vteen_${Date.now()}`).trim();
            const mimeType = file.type || 'application/octet-stream';
            const mode = this.getMode();
            const c = this.getConfig();

            if (mode === 'apps_script') {
                const buffer = await file.arrayBuffer();
                const b64 = github.arrayBufferToBase64(buffer);
                const res = await fetchWithTimeout(c.scriptUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body: JSON.stringify({
                        action: 'upload',
                        fileName,
                        mimeType,
                        base64: b64
                    })
                }, 60000);
                const data = await res.json();
                if (data.status !== 'success' || !data.file || !data.file.drive_id) {
                    throw new Error(data.message || 'Tải tệp lên Google Drive thất bại.');
                }
                if (data.quota) {
                    const limit = Number(data.quota.limit) || (15 * 1024 * 1024 * 1024);
                    const usage = Number(data.quota.usage) || 0;
                    safeSet(STORAGE_KEYS.GD_QUOTA_CACHE, JSON.stringify({
                        usage,
                        limit,
                        percent: Math.min(100, Number(((usage / limit) * 100).toFixed(2))),
                        savedAt: Date.now()
                    }));
                }
                return {
                    drive_id: sanitizeDriveId(data.file.drive_id),
                    file_name: data.file.file_name || fileName,
                    mime_type: data.file.mime_type || mimeType,
                    file_size: Number(data.file.file_size) || file.size,
                    created_at: data.file.created_at || new Date().toISOString().slice(0, 19).replace('T', ' '),
                    account_key: c.accountKey || 'drive1'
                };
            }

            if (mode === 'oauth') {
                const token = await this.getOAuthAccessToken();
                const metadata = { name: fileName, mimeType };
                if (c.folderId) metadata.parents = [c.folderId];

                const form = new FormData();
                form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
                form.append('file', file);

                const res = await fetchWithTimeout('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,createdTime', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${token}` },
                    body: form
                }, 60000);
                const data = await res.json();
                if (!res.ok || !data.id) {
                    throw new Error((data.error && data.error.message) || 'Google Drive API upload failed');
                }

                await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(data.id)}/permissions`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ role: 'reader', type: 'anyone' })
                }, 15000).catch(() => {});

                localStorage.removeItem(STORAGE_KEYS.GD_QUOTA_CACHE);
                return {
                    drive_id: sanitizeDriveId(data.id),
                    file_name: data.name || fileName,
                    mime_type: data.mimeType || mimeType,
                    file_size: Number(data.size) || file.size,
                    created_at: (data.createdTime || new Date().toISOString()).slice(0, 19).replace('T', ' '),
                    account_key: c.accountKey || 'drive1'
                };
            }

            throw new Error('Chế độ Google Drive không hợp lệ.');
        },
        async deleteFile(driveId) {
            const cleanId = sanitizeDriveId(driveId);
            if (!cleanId || !this.isConfigured()) return false;
            const mode = this.getMode();
            const c = this.getConfig();
            try {
                if (mode === 'apps_script') {
                    await fetchWithTimeout(c.scriptUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                        body: JSON.stringify({ action: 'delete', driveId: cleanId })
                    }, 20000);
                    localStorage.removeItem(STORAGE_KEYS.GD_QUOTA_CACHE);
                    return true;
                }
                if (mode === 'oauth') {
                    const token = await this.getOAuthAccessToken();
                    await fetchWithTimeout(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}`, {
                        method: 'DELETE',
                        headers: { 'Authorization': `Bearer ${token}` }
                    }, 20000);
                    localStorage.removeItem(STORAGE_KEYS.GD_QUOTA_CACHE);
                    return true;
                }
            } catch (e) {}
            return false;
        },
        getAppsScriptTemplate() {
            return [
                "const FOLDER_NAME = 'VTEEN_DRIVE';",
                "function getOrCreateFolder() {",
                "  const f = DriveApp.getFoldersByName(FOLDER_NAME);",
                "  if (f.hasNext()) return f.next();",
                "  const created = DriveApp.createFolder(FOLDER_NAME);",
                "  created.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);",
                "  return created;",
                "}",
                "function jsonOut(obj) {",
                "  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);",
                "}",
                "function doGet(e) {",
                "  try {",
                "    const action = (e && e.parameter && e.parameter.action) || 'quota';",
                "    const usage = DriveApp.getStorageUsed();",
                "    const limit = DriveApp.getStorageLimit() || (15 * 1024 * 1024 * 1024);",
                "    const folder = getOrCreateFolder();",
                "    if (action === 'list') {",
                "      const files = [], iter = folder.getFiles();",
                "      while (iter.hasNext() && files.length < 200) {",
                "        const file = iter.next();",
                "        files.push({ drive_id: file.getId(), file_name: file.getName(), mime_type: file.getMimeType(), file_size: file.getSize(), created_at: Utilities.formatDate(file.getDateCreated(), 'GMT+7', 'yyyy-MM-dd HH:mm:ss') });",
                "      }",
                "      return jsonOut({ status: 'success', usage, limit, folderId: folder.getId(), files });",
                "    }",
                "    return jsonOut({ status: 'success', usage, limit, folderId: folder.getId() });",
                "  } catch (err) { return jsonOut({ status: 'error', message: String(err) }); }",
                "}",
                "function doPost(e) {",
                "  try {",
                "    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');",
                "    if (body.action === 'delete' && body.driveId) {",
                "      DriveApp.getFileById(body.driveId).setTrashed(true);",
                "      return jsonOut({ status: 'success' });",
                "    }",
                "    const folder = getOrCreateFolder();",
                "    const name = String(body.fileName || ('vteen_' + Date.now())).replace(/[\\\\/:*?\"<>|]/g, '_');",
                "    const mime = String(body.mimeType || 'application/octet-stream');",
                "    const blob = Utilities.newBlob(Utilities.base64Decode(String(body.base64 || '')), mime, name);",
                "    const file = folder.createFile(blob);",
                "    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);",
                "    return jsonOut({",
                "      status: 'success',",
                "      file: { drive_id: file.getId(), file_name: file.getName(), mime_type: file.getMimeType(), file_size: file.getSize(), created_at: Utilities.formatDate(file.getDateCreated(), 'GMT+7', 'yyyy-MM-dd HH:mm:ss') },",
                "      quota: { usage: DriveApp.getStorageUsed(), limit: DriveApp.getStorageLimit() || (15 * 1024 * 1024 * 1024) }",
                "    });",
                "  } catch (err) { return jsonOut({ status: 'error', message: String(err) }); }",
                "}"
            ].join('\n');
        }
    };

    // --- UI / NAVBAR INITIALIZATION ---
    function initNavbar() {
        const menu = document.getElementById('mainMenu');
        if (!menu) return;

        const loggedIn = auth.isLoggedIn();
        const isAdmin = auth.isAdmin();
        const path = window.location.pathname.replace(/\\/g, '/');
        const isHome = /(^|\/)(index\.html)?$/.test(path) && !isSubFolder() && !window.location.search.includes('login=1');
        const isPhim = /phim\.html$/.test(path);
        const isDriver = /\/driver(\/|$)|driver\.html$/.test(path);
        const isTube = /\/tube(\/|$)/.test(path);
        const isLogin = /login\.html$/.test(path) || window.location.search.includes('login=1');
        const isAdminPage = /\/admin(\/|$)/.test(path);

        menu.innerHTML = `
            <a href="${resolveUrl('index.html')}" class="${isHome ? 'active' : ''}">
                <i class="fa fa-upload"></i>
                <span>Cap nhat</span>
            </a>
            <a href="${resolveUrl('phim.html')}" class="${isPhim ? 'active' : ''}">
                <i class="fa fa-film"></i>
                <span>Phim</span>
            </a>
            <a href="${resolveUrl('driver/index.html')}" class="${isDriver ? 'active' : ''}">
                <i class="fa-brands fa-google-drive" style="color: #00f2ff;"></i>
                <span>Driver</span>
            </a>
            <a href="${resolveUrl('tube/index.html')}" class="${isTube ? 'active' : ''}">
                <i class="fa-brands fa-youtube" style="color: #ff0000;"></i>
                <span>Tube</span>
            </a>
            ${isAdmin ? `
                <a href="${resolveUrl('admin/index.html')}" class="${isAdminPage ? 'active' : ''}">
                    <i class="fa fa-user-shield"></i>
                    <span>Admin</span>
                </a>
            ` : ''}
            ${!loggedIn ? `
                <a href="${resolveUrl('login.html')}" class="${isLogin ? 'active' : ''}">
                    <i class="fa fa-user-shield"></i>
                    <span>Login</span>
                </a>
            ` : `
                <a href="#" id="vteenLogoutBtn" class="logout-link" title="Dang xuat">
                    <i class="fa fa-right-from-bracket"></i>
                    <span>Thoat</span>
                </a>
            `}
        `;

        const logoutBtn = document.getElementById('vteenLogoutBtn');
        if (logoutBtn) {
            logoutBtn.addEventListener('click', function (e) {
                e.preventDefault();
                auth.logout();
                window.location.href = resolveUrl('index.html');
            });
        }
    }

    document.addEventListener('DOMContentLoaded', initNavbar);

    window.VTeen = {
        url: resolveUrl,
        escapeHtml,
        isSafeHttpUrl,
        sanitizeDriveId,
        validateUploadFile,
        compressImage,
        prepareGitImageUpload,
        fetchWithTimeout,
        getDataVersion,
        slugify,
        getPosterUrl,
        getFallbackPoster,
        normalizeMovieUrl,
        processAndCleanLinks,
        auth,
        github,
        gdrive,
        db,
        initNavbar
    };
})(window);
