"""两张 PNG 是否“肉眼一致”（视觉基线容差比较）。

只容忍字体抗锯齿级别的差异（不同渲染环境/字形栅格化边缘的零散噪声），
不放行版式位移、元素改色、圆角/边框变化等真实回退：

  1) 整图平均通道差 <= 1.5 / 255；
  2) 「显著差异」像素（任一通道差 > 24）占比 <= 0.5%；
  3) 显著差异的 8 邻域最大连通块 <= 16 像素（抗锯齿噪声是零散小点；
     改一个小图标颜色 / 圆角 / 位移会形成更大的连通块）；
  4) 2× 缩小（BOX）后同样满足：平均通道差 <= 1.5、显著差异（>24）占比 <= 0.5%
     （抹掉单像素噪声后仍能抓出大面积的轻微色偏或位移）。

PIL 不可用、尺寸不同、读图失败一律退出 1（调用方在字节不同时按“不一致”处理，
即无 PIL 时回退严格字节相等）。用法：python img-close.py <expected.png> <actual.png>
"""
import sys
import warnings

warnings.filterwarnings("ignore")
try:
    from PIL import Image, ImageChops, ImageStat
except Exception:
    sys.exit(1)

MAX_MEAN = 1.5
MAX_STRONG_PCT = 0.5
MAX_STRONG_COMPONENT = 16
STRONG_DELTA = 24


def _channel_max(diff):
    r, g, b = diff.split()
    return ImageChops.lighter(ImageChops.lighter(r, g), b)


def _max_component(mx, width):
    """显著差异像素（> STRONG_DELTA）的 8 邻域最大连通块；纯 PIL 字节扫描，只对稀疏点建集合。"""
    mask = mx.point(lambda v: 255 if v > STRONG_DELTA else 0)
    raw = mask.tobytes()
    points = set()
    pos = 0
    while True:
        pos = raw.find(b"\xff", pos)
        if pos < 0:
            break
        points.add(divmod(pos, width))
        pos += 1
    best = 0
    while points:
        start = points.pop()
        stack = [start]
        size = 1
        while stack:
            y, x = stack.pop()
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    if dy == 0 and dx == 0:
                        continue
                    nxt = (y + dy, x + dx)
                    if nxt in points:
                        points.remove(nxt)
                        stack.append(nxt)
                        size += 1
        if size > best:
            best = size
    return best


def analyze(expected, actual):
    a = Image.open(expected).convert("RGB")
    b = Image.open(actual).convert("RGB")
    if a.size != b.size:
        return None
    width, height = a.size
    total = width * height

    diff = ImageChops.difference(a, b)
    mean = sum(ImageStat.Stat(diff).mean) / 3.0
    mx = _channel_max(diff)
    hist = mx.histogram()
    strong = sum(hist[STRONG_DELTA + 1 :])
    strong_pct = strong * 100.0 / total
    max_comp = _max_component(mx, width)

    # 2× BOX 缩小：压掉单像素栅格噪声，保留区域级的颜色/位移变化
    w2, h2 = max(1, width // 2), max(1, height // 2)
    resample = getattr(getattr(Image, "Resampling", Image), "BOX", None)
    if resample is None:
        resample = getattr(Image, "BOX", Image.BILINEAR)
    a2 = a.resize((w2, h2), resample)
    b2 = b.resize((w2, h2), resample)
    d2 = ImageChops.difference(a2, b2)
    mean2 = sum(ImageStat.Stat(d2).mean) / 3.0
    mx2 = _channel_max(d2)
    hist2 = mx2.histogram()
    strong_pct2 = sum(hist2[STRONG_DELTA + 1 :]) * 100.0 / (w2 * h2)

    return {
        "mean": mean,
        "strong": strong,
        "strong_pct": strong_pct,
        "max_component": max_comp,
        "mean2": mean2,
        "strong2_pct": strong_pct2,
    }


def main():
    if len(sys.argv) < 3:
        sys.exit(1)
    try:
        s = analyze(sys.argv[1], sys.argv[2])
    except SystemExit:
        raise
    except Exception:
        sys.exit(1)
    if s is None:
        sys.exit(1)
    ok = (
        s["mean"] <= MAX_MEAN
        and s["strong_pct"] <= MAX_STRONG_PCT
        and s["max_component"] <= MAX_STRONG_COMPONENT
        and s["mean2"] <= MAX_MEAN
        and s["strong2_pct"] <= MAX_STRONG_PCT
    )
    if "--verbose" in sys.argv or "-v" in sys.argv:
        print(
            f"mean={s['mean']:.4f} strong={s['strong']} ({s['strong_pct']:.4f}%) "
            f"maxComponent={s['max_component']} mean2x={s['mean2']:.4f} "
            f"strong2x={s['strong2_pct']:.4f}% -> {'close' if ok else 'DIFFERENT'}"
        )
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
