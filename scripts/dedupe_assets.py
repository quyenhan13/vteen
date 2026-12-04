"""VTEEN asset dedupe + compress (one-shot maintenance).
- Gop file anh byte-giong-het-nhau: giu 1 ban canonical, sua ref trong data/*.json, xoa ban thua.
- Nen cac anh nang >400KB ve max 800px (ffmpeg), giu nguyen path.
- Cap nhat file_size trong images.json theo dung luong thuc te.
Chay: python scripts/dedupe_assets.py   (tu thu muc goc repo)
"""
import hashlib
import json
import os
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def get_data_files():
    base = ["data/catalog.json", "data/images.json", "data/drive.json", "data/posters.json"]
    if os.path.exists("data/movies.json"):
        base.insert(0, "data/movies.json")
    series_dir = "data/series"
    if os.path.isdir(series_dir):
        for fn in sorted(os.listdir(series_dir)):
            if fn.endswith(".json"):
                base.append(f"{series_dir}/{fn}")
    return [f for f in base if os.path.exists(f)]


IMG_EXT = (".jpg", ".jpeg", ".png", ".webp", ".gif")
HEAVY_BYTES = 400 * 1024


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def walk_replace(obj, mapping):
    """Thay the exact-match path trong moi string cua JSON."""
    if isinstance(obj, str):
        return mapping.get(obj, obj)
    if isinstance(obj, list):
        return [walk_replace(x, mapping) for x in obj]
    if isinstance(obj, dict):
        return {k: walk_replace(v, mapping) for k, v in obj.items()}
    return obj


def main():
    os.chdir(ROOT)
    # 1. Gom nhom trung hash
    groups = {}
    for root, _dirs, files in os.walk("uploads"):
        for f in files:
            if not f.lower().endswith(IMG_EXT):
                continue
            p = os.path.join(root, f).replace("\\", "/")
            groups.setdefault(sha256_of(p), []).append(p)

    dup_groups = {h: v for h, v in groups.items() if len(v) > 1}
    print(f"total images: {sum(len(v) for v in groups.values())} | dup groups: {len(dup_groups)}")

    # 2. Dem ref trong data json (uu tien giu file dang duoc phim dung)
    data_files = get_data_files()
    texts = {df: open(df, encoding="utf-8").read() for df in data_files}

    def file_weight(df):
        if df.startswith("data/series/") or df in ("data/movies.json", "data/catalog.json"):
            return 100
        if df == "data/images.json":
            return 10
        if df == "data/drive.json":
            return 5
        return 1

    mapping = {}  # loser -> canonical
    for h, paths in sorted(dup_groups.items()):
        def score(p):
            return sum(file_weight(df) for df in data_files if f'"{p}"' in texts[df])
        ranked = sorted(paths, key=lambda p: (-score(p), len(p), p))
        canon = ranked[0]
        print(f"keep [{score(canon)} refs] {canon}")
        for loser in ranked[1:]:
            mapping[loser] = canon
            print(f"  drop {loser}")

    # 3. Sua ref + dedupe list posters.json + ghi lai
    if mapping:
        for df in data_files:
            data = json.loads(texts[df])
            data = walk_replace(data, mapping)
            if isinstance(data, list) and all(isinstance(x, str) for x in data):
                data = list(dict.fromkeys(data))  # dedupe giu thu tu
            with open(df, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
                f.write("\n")
        for loser in mapping:
            os.remove(loser)
            print("deleted:", loser)

    # 4. Nen file nang >400KB (giam chieu ngang ve <=800px, giu path)
    heavy = []
    for root, _dirs, files in os.walk("uploads"):
        for f in files:
            if not f.lower().endswith(IMG_EXT):
                continue
            p = os.path.join(root, f).replace("\\", "/")
            if os.path.getsize(p) > HEAVY_BYTES:
                heavy.append(p)
    print(f"heavy files (>400KB): {len(heavy)}")
    for p in sorted(heavy):
        old = os.path.getsize(p)
        tmp = p + ".tmp.jpg"
        r = subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", p,
             "-vf", "scale='min(800,iw)':-2", "-q:v", "3", tmp],
            capture_output=True, text=True)
        if r.returncode == 0 and os.path.exists(tmp):
            os.replace(tmp, p)
            print(f"compressed {p}: {old} -> {os.path.getsize(p)}")
        else:
            print(f"SKIP {p}: {r.stderr.strip()[:120]}")
            if os.path.exists(tmp):
                os.remove(tmp)

    # 5. Cap nhat file_size thuc te trong images.json
    imgs = json.load(open("data/images.json", encoding="utf-8"))
    for item in imgs:
        fp = (item.get("file_path") or "").lstrip("/")
        if fp and os.path.exists(fp):
            item["file_size"] = os.path.getsize(fp)
    json.dump(imgs, open("data/images.json", "w", encoding="utf-8"),
              ensure_ascii=False, indent=2)
    print("images.json file_size synced. DONE.")


if __name__ == "__main__":
    main()
