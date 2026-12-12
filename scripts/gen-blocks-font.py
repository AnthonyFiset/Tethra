#!/usr/bin/env python3
"""Generate TethraBlocks.ttf: box drawing, block elements and powerline shapes.

Why this font exists: the terminal's DOM renderer draws every character from a
font, also the ones that have to touch their neighbours. The bundled JetBrains
Mono has none of them. The system font that steps in draws them for a line of
its own, shorter than a terminal row, so boxes, trees and bars break between
rows; and the shapes prompts are made of (separators, the branch mark) stay
blank. This font leads the terminal's font stack and maps those 172 characters
and no others: everything else falls through to the user's font.

How one outline fits every row: the font cannot know how tall a row is, because
the line height is a setting.

- Ink that leaves the cell through its top or bottom is drawn far past any row.
  The renderer's rows are exactly one cell tall and cut off what sticks out, so
  the ink ends where the next row's begins.
- Nothing cuts one cell off from the next in the same row. Ink that leaves
  through a side therefore ends a little way into the neighbouring cell. Cells
  start at fractions of a pixel, and two soft edges that only touch would leave
  a seam.
- Shapes that cannot be cut off (separators, diagonals, eighths of the height)
  fit the row exactly at line height 1.0. In a taller row they keep that size.

Two rules the terminal depends on, checked before the file is written:

- The font that leads the stack gives every row its height, so the ascent,
  descent and advance are JetBrains Mono's.
- The left side bearing of a glyph equals its leftmost point. WebKit places
  outlines by their bearing: with any other value the glyph moves sideways.

Usage, with the Python package fonttools installed:

  python3 scripts/gen-blocks-font.py            write the font
  python3 scripts/gen-blocks-font.py --check    fail if the font in the
                                                repository is not the one this
                                                script writes

Output: apps/ui/src/assets/fonts/TethraBlocks.ttf

Exit code: 0 done; 1 the font is not fit to ship, or --check found another one
in the repository; 2 usage error; 3 fonttools is not installed, and nothing was
written or compared.
"""

import argparse
import math
import sys
import unicodedata
from calendar import timegm
from io import BytesIO
from pathlib import Path

try:
    from fontTools import version as FONTTOOLS_VERSION
    from fontTools.fontBuilder import FontBuilder
    from fontTools.misc.timeTools import epoch_diff
    from fontTools.pens.pointInsidePen import PointInsidePen
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    from fontTools.ttLib import TTFont
    from fontTools.ttLib.tables._g_l_y_f import flagOverlapSimple
except ImportError as error:
    print(f"this script needs the Python package fonttools: {error}", file=sys.stderr)
    sys.exit(3)

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = Path("apps/ui/src/assets/fonts/TethraBlocks.ttf")

FAMILY = "Tethra Blocks"
CHARACTERS = (
    *range(0x2500, 0x2580),  # box drawing
    *range(0x2580, 0x25A0),  # block elements
    *range(0xE0A0, 0xE0A4),  # powerline: branch, line number, padlock, column number
    *range(0xE0B0, 0xE0B8),  # powerline: separators, filled and outlined
)

UNITS_PER_EM = 1000
ASCENT, DESCENT, LINE_GAP = 1020, -300, 0
WIN_ASCENT, WIN_DESCENT = 1080, 360
ADVANCE = 600

# Any fixed moment: the file's bytes must depend on nothing but this script.
TIMESTAMP = timegm((2026, 12, 1, 0, 0, 0)) - epoch_diff

# The cell the glyphs are drawn for, in font units. At the default text size on
# a Retina display (12.5 px, two device pixels each) a device pixel is 40 units,
# so these put every edge of a straight line on a whole pixel.
CELL = {
    "W": ADVANCE,  # width: 15 device pixels
    "H": 1360,     # height at line height 1.0: ascent and descent, each rounded to a pixel
    "T": 80,       # a light line: two device pixels, as thick as JetBrains Mono's hyphen
    "X": -20,      # vertical lines stand left of the centre: 15 pixels have no middle for two
    "Y": 0,        # horizontal lines run through the middle
    "O": 26,       # how far ink goes into the next cell: half a device pixel for 10 px text
}


# ---- coordinates ------------------------------------------------------------


class Ex:
    """A coordinate: a constant plus multiples of the cell's measures.

    Outlines are written in these rather than in numbers, so that a shape is
    stated once and holds for a cell of any size.
    """

    __slots__ = ("constant", "factors")

    def __init__(self, constant=0.0, factors=None):
        self.constant = float(constant)
        self.factors = dict(factors or {})

    @staticmethod
    def of(value):
        return value if isinstance(value, Ex) else Ex(value)

    def __add__(self, other):
        other = Ex.of(other)
        factors = dict(self.factors)
        for name, factor in other.factors.items():
            factors[name] = factors.get(name, 0.0) + factor
        return Ex(self.constant + other.constant, factors)

    __radd__ = __add__

    def __neg__(self):
        return self * -1

    def __sub__(self, other):
        return self + -Ex.of(other)

    def __rsub__(self, other):
        return Ex.of(other) - self

    def __mul__(self, number):
        return Ex(self.constant * number, {name: f * number for name, f in self.factors.items()})

    __rmul__ = __mul__

    def __truediv__(self, number):
        return self * (1.0 / number)

    def at(self, cell):
        return self.constant + sum(factor * cell[name] for name, factor in self.factors.items())

    def key(self):
        """Equal for two coordinates that are the same in every cell."""
        return (round(self.constant, 6), *(round(self.factors.get(name, 0.0), 6) for name in CELL))


W, H, T, X, Y, O = (Ex(factors={name: 1}) for name in CELL)

# The middle of a row is halfway between ascent and descent at every line
# height: the browser adds half of the extra height above and half below.
CENTRE_X, CENTRE_Y = W / 2, Ex((ASCENT + DESCENT) / 2)
LEFT, RIGHT = Ex(0), W
BOTTOM, TOP = CENTRE_Y - H / 2, CENTRE_Y + H / 2
# Where vertical and horizontal lines run.
LINE_X, LINE_Y = CENTRE_X + X, CENTRE_Y + Y
# Where ink ends that goes on in the next cell, and in the next row. The last
# two lie outside a row at line height 2, the tallest the settings offer.
PAST_LEFT, PAST_RIGHT = -O, W + O
FAR_BOTTOM, FAR_TOP = Ex(-1500), Ex(2200)


# ---- outlines ---------------------------------------------------------------
#
# A glyph is a list of contours, a contour a list of points (x, y, on curve).
# TrueType fills what lies to the right of a contour's direction.


def outline(points, hole=False):
    """One closed contour through points given as (x, y) or (x, y, on curve)."""
    contour = [(Ex.of(p[0]), Ex.of(p[1]), len(p) < 3 or p[2]) for p in points]
    at = [(x.at(CELL), y.at(CELL)) for x, y, _ in contour]
    area = sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(at, at[1:] + at[:1]))
    clockwise = area < 0
    return contour if clockwise != hole else contour[::-1]


def arc(cx, cy, rx, ry, start, end):
    """The points of an arc of an ellipse, its first point left out.

    Angles are in degrees, counter-clockwise from the right. A quadratic curve
    over 45 degrees strays from the true arc by 0.3 % of the radius.
    """
    count = math.ceil(round(abs(end - start) / 45, 6))
    half = math.radians((end - start) / count) / 2
    points = []
    for k in range(count):
        middle = math.radians(start) + half * (2 * k + 1)
        reach = 1 / math.cos(half)
        points.append((cx + rx * (reach * math.cos(middle)), cy + ry * (reach * math.sin(middle)), False))
        points.append((cx + rx * math.cos(middle + half), cy + ry * math.sin(middle + half), True))
    return points


def grid_lines(coordinates):
    """The distinct coordinates in order, and the place of each by its key."""
    lines = sorted({c.key(): c for c in coordinates}.values(), key=lambda c: c.at(CELL))
    for a, b in zip(lines, lines[1:]):
        assert a.at(CELL) < b.at(CELL), "two different grid lines in one place"
    return lines, {c.key(): i for i, c in enumerate(lines)}


def union_rects(rects):
    """Outline the union of rectangles given as (left, bottom, right, top).

    The union, because rectangles drawn side by side show a seam: each has a
    soft edge of its own where they meet. The edges of the rectangles make a
    grid; its filled squares are marked and their border is followed.
    """
    xs, column = grid_lines([x for rect in rects for x in (rect[0], rect[2])])
    ys, row = grid_lines([y for rect in rects for y in (rect[1], rect[3])])
    filled = {
        (i, j)
        for left, bottom, right, top in rects
        for i in range(column[left.key()], column[right.key()])
        for j in range(row[bottom.key()], row[top.key()])
    }

    # The sides of filled squares that face an empty one, clockwise around the
    # square, by the corner they start from.
    sides = {}
    for i, j in sorted(filled):
        for facing, start, end in (
            ((i - 1, j), (i, j), (i, j + 1)),
            ((i, j + 1), (i, j + 1), (i + 1, j + 1)),
            ((i + 1, j), (i + 1, j + 1), (i + 1, j)),
            ((i, j - 1), (i + 1, j), (i, j)),
        ):
            if facing not in filled:
                sides.setdefault(start, []).append(end)

    contours = []
    while sides:
        first = corner = min(sides)
        step = (0, 0)
        contour = []
        while True:
            # Two sides start at a corner where squares touch only there. The
            # one to the right belongs to the square being followed.
            ends = sides[corner]
            end = min(ends, key=lambda e: step[0] * (e[1] - corner[1]) - step[1] * (e[0] - corner[0]))
            ends.remove(end)
            if not ends:
                del sides[corner]
            next_step = (end[0] - corner[0], end[1] - corner[1])
            if next_step != step:
                contour.append((xs[corner[0]], ys[corner[1]], True))
            step, corner = next_step, end
            if corner == first:
                break
        contours.append(contour)
    return contours


# ---- box drawing ------------------------------------------------------------

NONE, LIGHT, HEAVY, DOUBLE = range(4)

# The line that leaves each character through its top, right, bottom and left.
BOX = {
    0x2500: (0, 1, 0, 1), 0x2501: (0, 2, 0, 2), 0x2502: (1, 0, 1, 0), 0x2503: (2, 0, 2, 0),
    0x250C: (0, 1, 1, 0), 0x250D: (0, 2, 1, 0), 0x250E: (0, 1, 2, 0), 0x250F: (0, 2, 2, 0),
    0x2510: (0, 0, 1, 1), 0x2511: (0, 0, 1, 2), 0x2512: (0, 0, 2, 1), 0x2513: (0, 0, 2, 2),
    0x2514: (1, 1, 0, 0), 0x2515: (1, 2, 0, 0), 0x2516: (2, 1, 0, 0), 0x2517: (2, 2, 0, 0),
    0x2518: (1, 0, 0, 1), 0x2519: (1, 0, 0, 2), 0x251A: (2, 0, 0, 1), 0x251B: (2, 0, 0, 2),
    0x251C: (1, 1, 1, 0), 0x251D: (1, 2, 1, 0), 0x251E: (2, 1, 1, 0), 0x251F: (1, 1, 2, 0),
    0x2520: (2, 1, 2, 0), 0x2521: (2, 2, 1, 0), 0x2522: (1, 2, 2, 0), 0x2523: (2, 2, 2, 0),
    0x2524: (1, 0, 1, 1), 0x2525: (1, 0, 1, 2), 0x2526: (2, 0, 1, 1), 0x2527: (1, 0, 2, 1),
    0x2528: (2, 0, 2, 1), 0x2529: (2, 0, 1, 2), 0x252A: (1, 0, 2, 2), 0x252B: (2, 0, 2, 2),
    0x252C: (0, 1, 1, 1), 0x252D: (0, 1, 1, 2), 0x252E: (0, 2, 1, 1), 0x252F: (0, 2, 1, 2),
    0x2530: (0, 1, 2, 1), 0x2531: (0, 1, 2, 2), 0x2532: (0, 2, 2, 1), 0x2533: (0, 2, 2, 2),
    0x2534: (1, 1, 0, 1), 0x2535: (1, 1, 0, 2), 0x2536: (1, 2, 0, 1), 0x2537: (1, 2, 0, 2),
    0x2538: (2, 1, 0, 1), 0x2539: (2, 1, 0, 2), 0x253A: (2, 2, 0, 1), 0x253B: (2, 2, 0, 2),
    0x253C: (1, 1, 1, 1), 0x253D: (1, 1, 1, 2), 0x253E: (1, 2, 1, 1), 0x253F: (1, 2, 1, 2),
    0x2540: (2, 1, 1, 1), 0x2541: (1, 1, 2, 1), 0x2542: (2, 1, 2, 1), 0x2543: (2, 1, 1, 2),
    0x2544: (2, 2, 1, 1), 0x2545: (1, 1, 2, 2), 0x2546: (1, 2, 2, 1), 0x2547: (2, 2, 1, 2),
    0x2548: (1, 2, 2, 2), 0x2549: (2, 1, 2, 2), 0x254A: (2, 2, 2, 1), 0x254B: (2, 2, 2, 2),
    0x2550: (0, 3, 0, 3), 0x2551: (3, 0, 3, 0),
    0x2552: (0, 3, 1, 0), 0x2553: (0, 1, 3, 0), 0x2554: (0, 3, 3, 0),
    0x2555: (0, 0, 1, 3), 0x2556: (0, 0, 3, 1), 0x2557: (0, 0, 3, 3),
    0x2558: (1, 3, 0, 0), 0x2559: (3, 1, 0, 0), 0x255A: (3, 3, 0, 0),
    0x255B: (1, 0, 0, 3), 0x255C: (3, 0, 0, 1), 0x255D: (3, 0, 0, 3),
    0x255E: (1, 3, 1, 0), 0x255F: (3, 1, 3, 0), 0x2560: (3, 3, 3, 0),
    0x2561: (1, 0, 1, 3), 0x2562: (3, 0, 3, 1), 0x2563: (3, 0, 3, 3),
    0x2564: (0, 3, 1, 3), 0x2565: (0, 1, 3, 1), 0x2566: (0, 3, 3, 3),
    0x2567: (1, 3, 0, 3), 0x2568: (3, 1, 0, 1), 0x2569: (3, 3, 0, 3),
    0x256A: (1, 3, 1, 3), 0x256B: (3, 1, 3, 1), 0x256C: (3, 3, 3, 3),
    0x2574: (0, 0, 0, 1), 0x2575: (1, 0, 0, 0), 0x2576: (0, 1, 0, 0), 0x2577: (0, 0, 1, 0),
    0x2578: (0, 0, 0, 2), 0x2579: (2, 0, 0, 0), 0x257A: (0, 2, 0, 0), 0x257B: (0, 0, 2, 0),
    0x257C: (0, 2, 0, 1), 0x257D: (1, 0, 2, 0), 0x257E: (0, 1, 0, 2), 0x257F: (2, 0, 1, 0),
}

# Dashed lines: dashes to a cell, thickness, vertical.
DASHES = {
    0x2504: (3, T, False), 0x2505: (3, T * 2, False), 0x2506: (3, T, True), 0x2507: (3, T * 2, True),
    0x2508: (4, T, False), 0x2509: (4, T * 2, False), 0x250A: (4, T, True), 0x250B: (4, T * 2, True),
    0x254C: (2, T, False), 0x254D: (2, T * 2, False), 0x254E: (2, T, True), 0x254F: (2, T * 2, True),
}

# Rounded corners: whether the line leaves through the bottom, and the right.
ROUNDED = {
    0x256D: (True, True), 0x256E: (True, False), 0x256F: (False, False), 0x2570: (False, True),
}


def named_arms(code):
    """The lines of a box drawing character according to its Unicode name.

    A part of a name states its own weight (DOWN LIGHT AND RIGHT UP HEAVY) or
    shares that of the part before it (LIGHT DOWN AND RIGHT).
    """
    weights = {"LIGHT": LIGHT, "SINGLE": LIGHT, "HEAVY": HEAVY, "DOUBLE": DOUBLE}
    sides = {
        "UP": ("UP",), "RIGHT": ("RIGHT",), "DOWN": ("DOWN",), "LEFT": ("LEFT",),
        "VERTICAL": ("UP", "DOWN"), "HORIZONTAL": ("RIGHT", "LEFT"),
    }
    arms = dict.fromkeys(("UP", "RIGHT", "DOWN", "LEFT"), NONE)
    weight = NONE
    for part in unicodedata.name(chr(code)).removeprefix("BOX DRAWINGS ").split(" AND "):
        words = part.split()
        weight = next((weights[word] for word in words if word in weights), weight)
        for word in words:
            for side in sides.get(word, ()):
                arms[side] = weight
    return tuple(arms.values())


def check_box_table():
    """Hold the table above to the names of its characters."""
    for code, arms in BOX.items():
        named = named_arms(code)
        assert arms == named, f"U+{code:04X} {unicodedata.name(chr(code))}: {arms}, expected {named}"


def box_glyph(arms):
    """A character made of light and heavy lines that meet in its middle."""
    if DOUBLE in arms:
        return box_double(arms)
    up, right, down, left = arms
    # Each line goes on to the far side of the thickest one that crosses it, so
    # that a corner is filled.
    across = max(up, down) * T / 2
    along = max(left, right) * T / 2
    rects = []
    if up:
        rects.append((LINE_X - up * T / 2, LINE_Y - along, LINE_X + up * T / 2, FAR_TOP))
    if right:
        rects.append((LINE_X - across, LINE_Y - right * T / 2, PAST_RIGHT, LINE_Y + right * T / 2))
    if down:
        rects.append((LINE_X - down * T / 2, FAR_BOTTOM, LINE_X + down * T / 2, LINE_Y + along))
    if left:
        rects.append((PAST_LEFT, LINE_Y - left * T / 2, LINE_X + across, LINE_Y + left * T / 2))
    return union_rects(rects)


def box_double(arms):
    """A character with a double line in it, alone or with light ones.

    The cell is divided into five columns and five rows. The middle three are
    one light line wide each, so a double line fills the first and the third of
    them and leaves the second empty: it is the border of a band three wide.
    Where bands meet, the border of their union is what a double corner or
    crossing looks like.
    """
    up, right, down, left = arms
    xs = [PAST_LEFT, *(LINE_X + T * n for n in (-1.5, -0.5, 0.5, 1.5)), PAST_RIGHT]
    ys = [FAR_BOTTOM, *(LINE_Y + T * n for n in (-1.5, -0.5, 0.5, 1.5)), FAR_TOP]
    vertical, horizontal = DOUBLE in (up, down), DOUBLE in (left, right)

    band = set()

    def add_band(columns, rows):
        band.update((i, j) for i in range(columns[0], columns[1] + 1) for j in range(rows[0], rows[1] + 1))

    # A band that ends in this cell ends at the far side of the band it meets,
    # or else in the middle, where the light line it meets closes it.
    if right == DOUBLE:
        add_band((1 if left == DOUBLE or vertical else 2, 4), (1, 3))
    if left == DOUBLE:
        add_band((0, 3 if right == DOUBLE or vertical else 2), (1, 3))
    if up == DOUBLE:
        add_band((1, 3), (1 if down == DOUBLE or horizontal else 2, 4))
    if down == DOUBLE:
        add_band((1, 3), (0, 3 if up == DOUBLE or horizontal else 2))

    def inside(i, j):  # a band goes on beyond the cell's edge
        return (min(max(i, 0), 4), min(max(j, 0), 4)) in band

    squares = {
        (i, j)
        for i, j in band
        if not all(inside(i + di, j + dj) for di in (-1, 0, 1) for dj in (-1, 0, 1))
    }

    def light_line(at_start, at_end, double_passes, double_ends):
        """The fifths that a light line fills of the middle column or row.

        One that leaves through both sides crosses everything. One that leaves
        through a single side stops where it meets a double line that passes
        by, or goes on to the far side of one that ends here, or else stops in
        the middle.
        """
        if at_start and at_end:
            return range(5)
        length = 1 if double_passes else 4 if double_ends else 3
        return range(length) if at_start else range(5 - length, 5)

    if LIGHT in (up, down):
        fifths = light_line(down == LIGHT, up == LIGHT, left == right == DOUBLE, horizontal)
        squares |= {(2, j) for j in fifths}
    if LIGHT in (left, right):
        fifths = light_line(left == LIGHT, right == LIGHT, up == down == DOUBLE, vertical)
        squares |= {(i, 2) for i in fifths}
    return union_rects([(xs[i], ys[j], xs[i + 1], ys[j + 1]) for i, j in squares])


def dashes(count, thickness, vertical):
    """A dashed line: ┄ ┆ ╌ and the like.

    Each dash has half a gap on either side, so the spacing goes on unchanged
    in the next cell. Vertical dashes also go on above and below the cell: a
    taller row shows more of them, where a hole would open between rows.
    """
    rects = []
    if vertical:
        for k in range(-count, 2 * count):
            low, high = (BOTTOM + H * ((k + part) / count) for part in (0.2, 0.8))
            rects.append((LINE_X - thickness / 2, low, LINE_X + thickness / 2, high))
    else:
        for k in range(count):
            near, far = (W * ((k + part) / count) for part in (0.2, 0.8))
            rects.append((near, LINE_Y - thickness / 2, far, LINE_Y + thickness / 2))
    return union_rects(rects)


def rounded(down, right):
    """A light line that turns a corner in a quarter circle: ╭ ╮ ╯ ╰."""
    side, rise = (1 if right else -1), (-1 if down else 1)
    # As wide as the cell allows: the circle's centre lies on the cell's side.
    radius = RIGHT - LINE_X if right else LINE_X - LEFT
    cx, cy = LINE_X + side * radius, LINE_Y + rise * radius
    start = 180 if right else 0
    end = start + (-90 if down == right else 90)
    outer, inner = radius + T / 2, radius - T / 2
    far_x, far_y = PAST_RIGHT if right else PAST_LEFT, FAR_BOTTOM if down else FAR_TOP
    return [outline([
        (cx - side * outer, far_y), (cx - side * outer, cy),
        *arc(cx, cy, outer, outer, start, end),
        (far_x, cy - rise * outer), (far_x, cy - rise * inner), (cx, cy - rise * inner),
        *arc(cx, cy, inner, inner, end, start),
        (cx - side * inner, far_y),
    ])]


def slanted(width, height):
    """How wide a light line is, measured level, when it rises by `height` over `width`."""
    return T * (math.hypot(width, height) / height)


def diagonal(rising, falling):
    """A light line from corner to corner, and a little past both: ╱ ╲ ╳."""
    half = slanted(CELL["W"], CELL["H"]) / 2
    left, right = LEFT - W * 0.04, RIGHT + W * 0.04
    low, high = BOTTOM - H * 0.04, TOP + H * 0.04
    contours = []
    if rising:
        contours.append(outline([(left - half, low), (left + half, low), (right + half, high), (right - half, high)]))
    if falling:
        contours.append(outline([(right - half, low), (right + half, low), (left + half, high), (left - half, high)]))
    return contours


# ---- block elements ---------------------------------------------------------


def blocks():
    upper_left = (PAST_LEFT, CENTRE_Y, CENTRE_X, FAR_TOP)
    upper_right = (CENTRE_X, CENTRE_Y, PAST_RIGHT, FAR_TOP)
    lower_left = (PAST_LEFT, FAR_BOTTOM, CENTRE_X, CENTRE_Y)
    lower_right = (CENTRE_X, FAR_BOTTOM, PAST_RIGHT, CENTRE_Y)

    def lower(eighths):
        return (PAST_LEFT, FAR_BOTTOM, PAST_RIGHT, BOTTOM + H * (eighths / 8))

    def left(eighths):
        return (PAST_LEFT, FAR_BOTTOM, W * (eighths / 8), FAR_TOP)

    rects = {
        0x2580: [(PAST_LEFT, CENTRE_Y, PAST_RIGHT, FAR_TOP)],                # ▀
        **{0x2580 + n: [lower(n)] for n in range(1, 8)},                     # ▁ to ▇
        0x2588: [(PAST_LEFT, FAR_BOTTOM, PAST_RIGHT, FAR_TOP)],              # █
        **{0x2590 - n: [left(n)] for n in range(1, 8)},                      # ▏ to ▉
        0x2590: [(CENTRE_X, FAR_BOTTOM, PAST_RIGHT, FAR_TOP)],               # ▐
        0x2594: [(PAST_LEFT, TOP - H / 8, PAST_RIGHT, FAR_TOP)],             # ▔
        0x2595: [(W * (7 / 8), FAR_BOTTOM, PAST_RIGHT, FAR_TOP)],            # ▕
        0x2596: [lower_left],                                                # ▖
        0x2597: [lower_right],                                               # ▗
        0x2598: [upper_left],                                                # ▘
        0x2599: [upper_left, lower_left, lower_right],                       # ▙
        0x259A: [upper_left, lower_right],                                   # ▚
        0x259B: [upper_left, upper_right, lower_left],                       # ▛
        0x259C: [upper_left, upper_right, lower_right],                      # ▜
        0x259D: [upper_right],                                               # ▝
        0x259E: [upper_right, lower_left],                                   # ▞
        0x259F: [upper_right, lower_left, lower_right],                      # ▟
        0x2591: shade(lambda column, row: (row + 2 * column) % 4 == 0),      # ░
        0x2592: shade(lambda column, row: (row + column) % 2 == 0),          # ▒
        0x2593: shade(lambda column, row: (row + 2 * column) % 4 != 0),      # ▓
    }
    return {code: union_rects(parts) for code, parts in rects.items()}


def shade(filled):
    """The squares of a shade, 12 to the width of a cell and 20 to its height.

    Both numbers are multiples of the patterns' period of four, so a shade goes
    on unbroken in the next cell. It also goes on above and below, far enough
    for a row at line height 2.

    The cell's sides run through the middle of squares. Cells lie up to half a
    device pixel apart: with squares that end at the side, that shows as a line
    darker or lighter than the shade, while halves that overlap by as much
    only make a square a little wider here and there.
    """
    columns, rows, overlap = 12, 20, 10

    def span(i, j):
        left, right = W * ((i - 0.5) / columns), W * ((i + 0.5) / columns)
        # A row without a gap beside the cell's side is solid ink like any other.
        if i == 0:
            left = PAST_LEFT if filled(-1, j) else LEFT - overlap
        if i == columns:
            right = PAST_RIGHT if filled(columns + 1, j) else RIGHT + overlap
        return left, right

    squares = []
    for j in range(-10, rows + 10):
        for i in filter(lambda i: filled(i, j), range(columns + 1)):
            left, right = span(i, j)
            squares.append((left, BOTTOM + H * (j / rows), right, BOTTOM + H * ((j + 1) / rows)))
    return squares


# ---- powerline --------------------------------------------------------------


def mirrored(contours):
    return [outline([(W - x, y, on) for x, y, on in contour]) for contour in contours]


def separators(flat):
    """The four that point right, filled ones with their straight side at `flat`."""
    point = slanted(CELL["W"], CELL["H"] / 2)
    half = H / 2
    return {
        0xE0B0: [outline([
            (flat, BOTTOM), (flat, TOP), (LEFT, TOP), (RIGHT, CENTRE_Y), (LEFT, BOTTOM),
        ])],
        0xE0B1: [outline([
            (LEFT, TOP), (LEFT + point, TOP), (RIGHT, CENTRE_Y),
            (LEFT + point, BOTTOM), (LEFT, BOTTOM), (RIGHT - point, CENTRE_Y),
        ])],
        0xE0B4: [outline([
            (flat, BOTTOM), (flat, TOP), (LEFT, TOP), *arc(LEFT, CENTRE_Y, W, half, 90, -90),
        ])],
        0xE0B5: [outline([
            (LEFT, TOP), *arc(LEFT, CENTRE_Y, W, half, 90, -90),
            (LEFT, BOTTOM + T), *arc(LEFT, CENTRE_Y, W - T, half - T, -90, 90),
        ])],
    }


def powerline():
    """The separators that join the segments of a prompt.

    They are as tall as the row at line height 1.0. The straight side of a
    filled one goes into the segment it closes, which has its colour. One that
    points left goes further in: the segment behind it is painted later and its
    background begins on a whole pixel, up to half a pixel after the cell does,
    while the separator may be drawn half a pixel early. 100 units are more
    than that pixel at any size, and the background covers the rest.
    """
    pointing_right = separators(PAST_LEFT)
    pointing_left = {code + 2: mirrored(contours) for code, contours in separators(Ex(-100)).items()}
    return pointing_right | pointing_left


def pictographs():
    """The marks of a prompt: branch, line number, padlock, column number.

    They stand on the baseline like capitals and touch nothing, so they are
    given in plain numbers: whole device pixels at the default text size.
    """
    stroke = 80

    def node(x, y, direction):
        """Around a dot that a line enters, from one side of the line to the other."""
        radius = 100
        half = math.degrees(math.asin(stroke / 2 / radius))
        start = direction - half
        first = (x + radius * math.cos(math.radians(start)), y + radius * math.sin(math.radians(start)))
        return [first, *arc(x, y, radius, radius, start, start - 360 + 2 * half)]

    trunk, branch, low, high = 160, 440, 80, 640
    bend = (240, 520)  # the centre of the branch's turn into the trunk
    branch_mark = [outline([
        *node(trunk, high, 270),
        (trunk + 40, 360), (bend[0], 360), *arc(*bend, 160, 160, 270, 360),
        *node(branch, high, 270),
        (branch + 40, bend[1]), *arc(*bend, 240, 240, 360, 270), (trunk + 40, 280),
        *node(trunk, low, 90),
    ])]

    padlock = [
        outline([
            (80, 0), (80, 360), (120, 360), (120, 460), *arc(300, 460, 180, 180, 180, 0),
            (480, 360), (520, 360), (520, 0),
        ]),
        outline([(200, 360), (200, 460), *arc(300, 460, 100, 100, 180, 0), (400, 360)], hole=True),
    ]

    thin = 60
    letter_l = outline([
        (40, 360), (40, 720), (40 + thin, 720), (40 + thin, 360 + thin), (260, 360 + thin), (260, 360),
    ])
    letter_c = outline([
        (260, 720), (160, 720), *arc(160, 600, 120, 120, 90, 180), (40, 480), *arc(160, 480, 120, 120, 180, 270),
        (260, 360), (260, 360 + thin), (160, 360 + thin),
        *arc(160, 480, 120 - thin, 120 - thin, 270, 180), (40 + thin, 600), *arc(160, 600, 120 - thin, 120 - thin, 180, 90),
        (260, 720 - thin),
    ])
    letter_n = outline([
        (320, -40), (320, 320), (390, 320), (500, 87), (500, 320), (560, 320),
        (560, -40), (490, -40), (380, 193), (380, -40),
    ])
    return {
        0xE0A0: branch_mark,
        0xE0A1: [letter_l, letter_n],
        0xE0A2: padlock,
        0xE0A3: [letter_c, letter_n],
    }


# ---- the font ---------------------------------------------------------------


def all_glyphs():
    """The contours of every character by code point."""
    check_box_table()
    return {
        **{code: box_glyph(arms) for code, arms in BOX.items()},
        **{code: dashes(*dash) for code, dash in DASHES.items()},
        **{code: rounded(*corner) for code, corner in ROUNDED.items()},
        0x2571: diagonal(rising=True, falling=False),
        0x2572: diagonal(rising=False, falling=True),
        0x2573: diagonal(rising=True, falling=True),
        **blocks(),
        **powerline(),
        **pictographs(),
    }


def truetype_glyph(contours):
    pen = TTGlyphPen(None)
    for contour in contours:
        points = [(round(x.at(CELL)), round(y.at(CELL)), on) for x, y, on in contour]
        # The pen starts on the curve. A turned contour may begin off it.
        start = next(i for i, point in enumerate(points) if point[2])
        points = points[start:] + points[:start]
        pen.moveTo(points[0][:2])
        control = []
        for x, y, on in points[1:] + points[:1]:
            if not on:
                control.append((x, y))
            elif control:
                pen.qCurveTo(*control, (x, y))
                control = []
            elif (x, y) != points[0][:2]:
                pen.lineTo((x, y))
        pen.closePath()
    return pen.glyph(dropImpliedOnCurves=False)


def build():
    """The bytes of the font file."""
    outlines = all_glyphs()
    names = {code: f"uni{code:04X}" for code in sorted(outlines)}
    glyphs = {".notdef": TTGlyphPen(None).glyph()}
    glyphs.update((name, truetype_glyph(outlines[code])) for code, name in names.items())
    # The two strokes of a cross are separate contours that overlap, which the
    # format asks to be told.
    glyphs[names[0x2573]].flags[0] |= flagOverlapSimple

    builder = FontBuilder(UNITS_PER_EM, isTTF=True)
    builder.setupGlyphOrder(list(glyphs))
    builder.setupCharacterMap(names)
    builder.setupGlyf(glyphs)
    builder.setupHorizontalMetrics(
        {name: (ADVANCE, glyph.xMin if glyph.numberOfContours else 0) for name, glyph in glyphs.items()}
    )
    builder.setupHorizontalHeader(ascent=ASCENT, descent=DESCENT, lineGap=LINE_GAP)
    builder.setupOS2(
        sTypoAscender=ASCENT,
        sTypoDescender=DESCENT,
        sTypoLineGap=LINE_GAP,
        usWinAscent=WIN_ASCENT,
        usWinDescent=WIN_DESCENT,
    )
    builder.setupNameTable({"familyName": FAMILY, "styleName": "Regular"})
    builder.setupPost()

    font = builder.font
    font.recalcTimestamp = False
    font["head"].created = font["head"].modified = TIMESTAMP
    file = BytesIO()
    font.save(file)
    return file.getvalue()


def self_check(font):
    """Everything wrong with a finished font, as a list of sentences."""
    problems = []

    def expect(what, found, wanted):
        if found != wanted:
            problems.append(f"{what}: {found}, expected {wanted}")

    characters = font.getBestCmap()
    expect("characters missing", [f"U+{c:04X}" for c in CHARACTERS if c not in characters], [])
    expect("characters that are not this font's", [f"U+{c:04X}" for c in characters if c not in CHARACTERS], [])
    expect("number of characters", len(characters), 172)

    glyf, hmtx = font["glyf"], font["hmtx"]
    for name in font.getGlyphOrder():
        advance, bearing = hmtx[name]
        expect(f"{name}: advance", advance, 600)
        glyph = glyf[name]
        if glyph.numberOfContours:
            leftmost = min(x for x, _ in glyph.coordinates)
            expect(f"{name}: left side bearing", bearing, leftmost)
        elif name != ".notdef":
            problems.append(f"{name}: no ink")

    # In numbers, not in the names above: a change to those must show up here.
    hhea, os2 = font["hhea"], font["OS/2"]
    expect("units per em", font["head"].unitsPerEm, 1000)
    expect("hhea ascent, descent, gap", (hhea.ascent, hhea.descent, hhea.lineGap), (1020, -300, 0))
    expect("typo ascent, descent, gap", (os2.sTypoAscender, os2.sTypoDescender, os2.sTypoLineGap), (1020, -300, 0))
    expect("win ascent, descent", (os2.usWinAscent, os2.usWinDescent), (1080, 360))
    expect("family name", font["name"].getDebugName(1), "Tethra Blocks")

    for code in (*BOX, *ROUNDED):
        if code in characters:
            expect(f"U+{code:04X} {chr(code)}: lines at its sides", drawn_arms(font, characters[code]), named_arms(code))
    return problems


def drawn_arms(font, name):
    """The lines that cross the sides of a glyph's cell, read from its outline.

    Three samples from the middle of where a line runs tell the kinds apart: a
    light line covers the first, a heavy one the first two, a double one the
    last two.
    """
    kinds = {
        (False, False, False): NONE, (True, False, False): LIGHT,
        (True, True, False): HEAVY, (False, True, True): DOUBLE,
    }
    glyphs = font.getGlyphSet()

    def ink(x, y):
        pen = PointInsidePen(glyphs, (x.at(CELL), y.at(CELL)))
        glyphs[name].draw(pen)
        return bool(pen.getResult())

    def kind(sample):
        patterns = {tuple(ink(*sample(T * offset * way)) for offset in (0, 0.75, 1.25)) for way in (-1, 1)}
        return kinds.get(patterns.pop(), "unclear") if len(patterns) == 1 else "lopsided"

    return (
        kind(lambda offset: (LINE_X + offset, TOP)),
        kind(lambda offset: (RIGHT, LINE_Y + offset)),
        kind(lambda offset: (LINE_X + offset, BOTTOM)),
        kind(lambda offset: (LEFT, LINE_Y + offset)),
    )


def compare(built):
    """Whether the font in the repository is the one just built."""
    try:
        committed = (ROOT / OUTPUT).read_bytes()
    except FileNotFoundError:
        print(f"{OUTPUT} is missing: run python3 scripts/gen-blocks-font.py", file=sys.stderr)
        return False
    if committed == built:
        print(f"{OUTPUT} is what this script writes ({len(built)} bytes, {len(CHARACTERS)} glyphs)")
        return True
    old, new = TTFont(BytesIO(committed)), TTFont(BytesIO(built))
    tags = sorted({*old.reader.keys(), *new.reader.keys()})
    differing = [tag for tag in tags if tag not in old.reader or tag not in new.reader or old.reader[tag] != new.reader[tag]]
    print(
        f"{OUTPUT} is not what this script writes: {len(committed)} bytes there, {len(built)} built with "
        f"fontTools {FONTTOOLS_VERSION}; tables that differ: {', '.join(differing)}.\n"
        "Run python3 scripts/gen-blocks-font.py and commit the result.",
        file=sys.stderr,
    )
    return False


def main():
    parser = argparse.ArgumentParser(description="Generate the terminal's box drawing, block and powerline font.")
    parser.add_argument("--check", action="store_true", help="compare with the font in the repository, write nothing")
    args = parser.parse_args()

    built = build()
    problems = self_check(TTFont(BytesIO(built)))
    if problems:
        print("the font is not fit to ship:", *problems, sep="\n  ", file=sys.stderr)
        return 1
    if args.check:
        return 0 if compare(built) else 1
    (ROOT / OUTPUT).parent.mkdir(parents=True, exist_ok=True)
    (ROOT / OUTPUT).write_bytes(built)
    print(f"wrote {OUTPUT} ({len(built)} bytes, {len(CHARACTERS)} glyphs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
