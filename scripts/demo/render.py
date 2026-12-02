"""Render docs/media/demo-transcript.json (written by scripts/demo/record.ts) into a vertical chat video.

    python3 scripts/demo/render.py            # -> docs/media/saga-mcp-demo.mp4

Needs Pillow and ffmpeg. Fonts: macOS system fonts by default; set DEMO_FONT / DEMO_MONO to .ttf/.ttc paths elsewhere.
"""
import json
import os
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
SRC = os.path.join(ROOT, 'docs', 'media', 'demo-transcript.json')
OUT = os.path.join(ROOT, 'docs', 'media', 'saga-mcp-demo.mp4')

W, H, FPS = 720, 1280, 20
HEADER = 118
TOP, BOTTOM = HEADER + 24, H - 40
PAD, GAP = 22, 22
BUBBLE_W = 560

SANS = os.environ.get('DEMO_FONT', '/System/Library/Fonts/Helvetica.ttc')
MONO = os.environ.get('DEMO_MONO', '/System/Library/Fonts/Menlo.ttc')


def font(path, size, index=0):
    return ImageFont.truetype(path, size, index=index)


F_TEXT = font(SANS, 27)
F_BOLD = font(SANS, 27, 1)
F_EN = font(SANS, 20, 2)
F_MONO = font(MONO, 20)
F_MONO_B = font(MONO, 20, 1)
F_H1 = font(SANS, 30, 1)
F_H2 = font(SANS, 20)
F_TITLE = font(SANS, 44, 1)
F_TITLE_EN = font(SANS, 28, 2)
F_SMALL = font(SANS, 22)

BG = (244, 245, 247)
INK = (17, 24, 39)
GREY = (107, 114, 128)
USER_BG = (37, 99, 235)
ASSIST_BG = (255, 255, 255)
BORDER = (221, 225, 231)
TOOL_BG = (238, 242, 255)
TOOL_INK = (55, 48, 163)
HEAD_BG = (31, 41, 55)


def wrap(text, f, maxw):
    lines = []
    for para in text.split('\n'):
        words, cur = para.split(' '), ''
        for w in words:
            t = (cur + ' ' + w).strip() if cur else w
            if f.getlength(t) <= maxw:
                cur = t
            else:
                if cur:
                    lines.append(cur)
                cur = w
        lines.append(cur)
    return lines


def line_h(f):
    a, d = f.getmetrics()
    return a + d + 6


class Block:
    """One message laid out once; drawn at any y."""

    def __init__(self, m):
        self.m = m
        self.role = m['role']
        if self.role == 'tool':
            head = f"⚙ {m['name']}" + (f"({m['args']})" if m['args'] else '')
            self.lines = [(head, F_MONO_B)] + [(l, F_MONO) for l in wrap('→ ' + m['result'], F_MONO, BUBBLE_W - 2 * 16)]
            self.inner_w = max(f.getlength(t) for t, f in self.lines)
            self.bw = int(self.inner_w + 2 * 16)
            self.bh = sum(line_h(f) for _, f in self.lines) + 2 * 10
            self.en = []
        else:
            body = wrap(m['ro'], F_TEXT, BUBBLE_W - 2 * PAD)
            self.lines = [(l, F_TEXT) for l in body]
            self.inner_w = max(F_TEXT.getlength(l) for l in body)
            self.bw = int(self.inner_w + 2 * PAD)
            self.bh = len(body) * line_h(F_TEXT) + 2 * 16
            self.en = wrap(m['en'], F_EN, BUBBLE_W)
        self.h = self.bh + (len(self.en) * line_h(F_EN) + 6 if self.en else 0)

    def x(self):
        return W - 28 - self.bw if self.role == 'user' else 28

    def draw(self, d, y, alpha=1.0):
        x = self.x()

        def mix(c, bg=BG):
            return tuple(int(bg[i] + (c[i] - bg[i]) * alpha) for i in range(3))

        if self.role == 'tool':
            d.rounded_rectangle([x, y, x + self.bw, y + self.bh], 12, fill=mix(TOOL_BG))
            ty = y + 10
            for t, f in self.lines:
                d.text((x + 16, ty), t, font=f, fill=mix(TOOL_INK))
                ty += line_h(f)
            return
        user = self.role == 'user'
        d.rounded_rectangle([x, y, x + self.bw, y + self.bh], 22, fill=mix(USER_BG if user else ASSIST_BG),
                            outline=None if user else mix(BORDER), width=2)
        ty = y + 16
        for t, f in self.lines:
            d.text((x + PAD, ty), t, font=f, fill=mix((255, 255, 255) if user else INK))
            ty += line_h(f)
        ey = y + self.bh + 6
        for l in self.en:
            lx = W - 28 - F_EN.getlength(l) if user else 28
            d.text((lx, ey), l, font=F_EN, fill=mix(GREY))
            ey += line_h(F_EN)


def header(d, story_no, total):
    d.rectangle([0, 0, W, HEADER], fill=HEAD_BG)
    d.text((28, 22), 'Asistent AI + saga-mcp', font=F_H1, fill=(255, 255, 255))
    d.text((28, 66), 'Firmă demo · date sintetice / synthetic demo data', font=F_H2, fill=(156, 163, 175))
    if story_no:
        s = f'{story_no}/{total}'
        d.text((W - 28 - F_H2.getlength(s), 30), s, font=F_H2, fill=(156, 163, 175))


def title_frame(story, no, total):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    header(d, no, total)
    y = 470
    d.text((60, y), f'{no}', font=font(SANS, 96, 1), fill=USER_BG)
    y += 130
    for l in wrap(story['title_ro'], F_TITLE, W - 120):
        d.text((60, y), l, font=F_TITLE, fill=INK)
        y += line_h(F_TITLE)
    y += 8
    d.text((60, y), story['title_en'], font=F_TITLE_EN, fill=GREY)
    return img


def chat_frame(blocks, shown, offset, new_alpha, no, total, typing=False):
    img = Image.new('RGB', (W, H), BG)
    d = ImageDraw.Draw(img)
    y = TOP - offset
    for i, b in enumerate(blocks[:shown]):
        a = new_alpha if i == shown - 1 else 1.0
        slide = int((1 - a) * 30) if i == shown - 1 else 0
        if y + b.h > TOP - 400:
            b.draw(d, y + slide, a)
        y += b.h + GAP
    if typing:
        d.rounded_rectangle([28, y, 128, y + 50], 22, fill=ASSIST_BG, outline=BORDER, width=2)
        for k in range(3):
            d.ellipse([52 + k * 20, y + 20, 62 + k * 20, y + 30], fill=GREY)
    header(d, no, total)
    return img


def content_height(blocks, n):
    return sum(b.h + GAP for b in blocks[:n])


def hold_seconds(m):
    if m['role'] == 'tool':
        return 0.9
    words = len(m['ro'].split())
    return max(1.6, min(6.5, 0.9 + words * 0.13))


def main():
    data = json.load(open(SRC, encoding='utf-8'))
    stories = data['stories']
    ff = subprocess.Popen(
        ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
         '-c:v', 'libx264', '-preset', 'slow', '-tune', 'stillimage', '-crf', '30', '-pix_fmt', 'yuv420p',
         '-movflags', '+faststart', OUT],
        stdin=subprocess.PIPE,
    )
    frames = 0

    def emit(img, seconds):
        nonlocal frames
        raw = img.tobytes()
        for _ in range(max(1, int(round(seconds * FPS)))):
            ff.stdin.write(raw)
            frames += 1

    area = BOTTOM - TOP
    for no, story in enumerate(stories, 1):
        emit(title_frame(story, no, len(stories)), 1.6)
        blocks = [Block(m) for m in story['messages']]
        offset = 0
        for n in range(1, len(blocks) + 1):
            target = max(0, content_height(blocks, n) - GAP - area)
            if blocks[n - 1].role == 'assistant':
                emit(chat_frame(blocks, n - 1, offset, 1.0, no, len(stories), typing=True), 0.6)
            steps = 7
            for k in range(1, steps + 1):
                t = k / steps
                ease = 1 - (1 - t) ** 3
                emit(chat_frame(blocks, n, offset + (target - offset) * ease, ease, no, len(stories)), 1 / FPS)
            offset = target
            emit(chat_frame(blocks, n, offset, 1.0, no, len(stories)), hold_seconds(blocks[n - 1].m))
        emit(chat_frame(blocks, len(blocks), offset, 1.0, no, len(stories)), 1.2)
    ff.stdin.close()
    ff.wait()
    print(f'{OUT}: {frames / FPS:.1f} s, {os.path.getsize(OUT) / 1e6:.2f} MB')
    return ff.returncode


if __name__ == '__main__':
    sys.exit(main())
