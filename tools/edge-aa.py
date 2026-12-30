"""線の縁のアンチエイリアスを数える。黒(min(R,G,B) < 60)に上下左右で隣り合う画素のうち、中間調(60〜240)の割合。

潰れた縁ほど小さい。使い方: python3 tools/edge-aa.py <png>...(numpy と pillow が要る)
"""
import sys

import numpy as np
from PIL import Image

for path in sys.argv[1:]:
    im = Image.open(path).convert('RGBA')
    bg = Image.new('RGBA', im.size, (255, 255, 255, 255))
    bg.alpha_composite(im)
    v = np.asarray(bg.convert('RGB')).min(2)
    ink = v < 60
    near = np.zeros_like(ink)
    near[1:] |= ink[:-1]
    near[:-1] |= ink[1:]
    near[:, 1:] |= ink[:, :-1]
    near[:, :-1] |= ink[:, 1:]
    edge = v[near & ~ink]
    print(path, f'{((edge >= 60) & (edge <= 240)).mean():.2f}' if edge.size else 'インクなし')
