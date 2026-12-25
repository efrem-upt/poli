"""Read the printed cell boundaries of timetable PDFs. Coordinates include merged cells."""
import io
import json
import sys
from statistics import median

import pdfplumber


def is_fill(obj):
    """A cell's background: a filled box that is not a border drawn as a thin bar."""
    return (obj["object_type"] == "rect" and obj.get("fill") and not obj.get("stroke")
            and min(obj["width"], obj["height"]) >= 1.5)


def merged_fills(page):
    """A coloured cell that spans several rows is painted as one box per row, with no line
    between them. Read as borders, those inner edges cut a three-hour class into pieces, one
    per printed line. Stack the boxes of one colour back into the cell they paint, so that only
    its outline remains. Where a colour meets another, the edge is kept: some printouts draw no
    line there at all."""
    columns = {}
    for rect in page.rects:
        if is_fill(rect):
            key = (str(rect.get("non_stroking_color")), round(rect["x0"]), round(rect["x1"]))
            columns.setdefault(key, []).append(rect)
    merged = []
    for boxes in columns.values():
        boxes.sort(key=lambda r: r["top"])
        current = dict(boxes[0])
        for box in boxes[1:]:
            if box["top"] <= current["bottom"] + 0.5:
                current["bottom"] = max(current["bottom"], box["bottom"])
            else:
                merged.append(current)
                current = dict(box)
        merged.append(current)
    for box in merged:
        box["height"] = box["bottom"] - box["top"]
        box["y0"], box["y1"] = page.height - box["bottom"], page.height - box["top"]
    return merged


def diagonals(page):
    """Thin "/" shapes drawn across a cell: what is written there is held every other week."""
    def corner(shape, x, y):
        return any(abs(px - x) < 1.5 and abs(py - y) < 1.5 for px, py in shape["pts"])
    return [s for s in page.curves + page.lines
            if s["width"] >= 8 and s["height"] >= 8
            and corner(s, s["x1"], s["top"]) and corner(s, s["x0"], s["bottom"])
            and not corner(s, s["x0"], s["top"]) and not corner(s, s["x1"], s["bottom"])]


def phrases(chars, width, tolerance):
    """The separate pieces of text in a box: words set apart by more than a space, or on a line of
    their own. A line that only wrapped because the box is narrow ("M.a.c. Jinyoung" over "Cho")
    stays with the one above."""
    lines = []
    for word in sorted(pdfplumber.utils.extract_words(chars, x_tolerance=1, y_tolerance=tolerance),
                       key=lambda w: w["top"]):
        if lines and word["top"] - lines[-1][0]["top"] <= tolerance:
            lines[-1].append(word)
        else:
            lines.append([word])
    pieces, above = [], None
    for line in lines:
        line.sort(key=lambda w: w["x0"])
        size = line[0]["bottom"] - line[0]["top"]
        wrapped = above and (above[-1]["x1"] - above[0]["x0"] + 0.3 * size
                             + line[0]["x1"] - line[0]["x0"] > width - 1)
        if wrapped:
            pieces[-1].append(line[0])
        else:
            pieces.append([line[0]])
        for previous, word in zip(line, line[1:]):
            if word["x0"] - previous["x1"] > size / 2:
                pieces.append([word])
            else:
                pieces[-1].append(word)
        above = line
    return pieces


def diagonal_sides(page, cell, strokes, tolerance):
    """For a cell crossed by diagonals: the text [upper left of them, lower right, outside them], or
    [] when it is all one class, written across the line or to one side of it. None without one."""
    left, top, right, bottom = cell
    # A diagonal of this cell starts at its top; a room line may be printed under it.
    mine = [d for d in strokes if d["x0"] > left - 1.5 and d["x1"] < right + 1.5 and abs(d["top"] - top) < 1.5
            and d["bottom"] < bottom + 1.5 and d["height"] > (bottom - top) / 2]
    if not mine:
        return None

    def within(char, x0, y0, x1, y1):
        return x0 <= (char["x0"] + char["x1"]) / 2 < x1 and y0 <= (char["top"] + char["bottom"]) / 2 < y1

    rest = [c for c in page.chars if within(c, *cell)]
    upper, lower = [], []
    for d in sorted(mine, key=lambda d: d["x0"]):
        box = (d["x0"], d["top"], d["x1"], d["bottom"])
        inside = [c for c in rest if within(c, *box)]
        rest = [c for c in rest if not within(c, *box)]
        for piece in phrases(inside, d["width"], tolerance):
            x = (min(w["x0"] for w in piece) + max(w["x1"] for w in piece)) / 2
            y = (min(w["top"] for w in piece) + max(w["bottom"] for w in piece)) / 2
            line = d["bottom"] - (x - d["x0"]) * d["height"] / d["width"]
            (upper if y < line else lower).append(" ".join(w["text"] for w in piece))
    if not (upper and lower):
        return []
    return [" ".join(upper), " ".join(lower),
            pdfplumber.utils.extract_text(rest, x_tolerance=1, y_tolerance=tolerance).strip()]


def extract(page):
    fills = merged_fills(page)
    outlines = {"explicit_vertical_lines": fills, "explicit_horizontal_lines": fills}
    page = page.filter(lambda obj: not is_fill(obj))
    heights = [c["height"] for c in page.chars if c["text"].isalpha()]
    # Small Excel printouts can fit two lines of type into two PDF points.
    tolerance = min(2, median(heights) / 6) if heights else 1
    tables = page.find_tables(outlines)
    if not tables:
        # Some Excel printouts fit a whole week on a very small page.
        tables = page.find_tables({**outlines, **{key: 1 for key in (
            "snap_tolerance", "intersection_tolerance", "join_tolerance", "edge_min_length"
        )}})
    result = []
    strokes = diagonals(page)
    for table in tables:
        cells = []
        for row, values in zip(table.rows, table.extract(x_tolerance=1, y_tolerance=tolerance)):
            for rect, value in zip(row.cells, values):
                if rect and value and value.strip():
                    sides = diagonal_sides(page, rect, strokes, tolerance)
                    cells.append([*(round(n, 2) for n in rect), value.strip(), *([] if sides is None else [sides])])
        # An outer frame may enclose several individually bordered activities.
        # pdfplumber returns its text again as a single, overlapping cell.
        def encloses_activities(frame):
            left, top, right, bottom, text = frame[:5]
            inside = (other for other in cells if other is not frame and
                      left <= other[0] and top <= other[1] and
                      right >= other[2] and bottom >= other[3] and
                      other[2] - other[0] > 1 and other[3] - other[1] > 1)
            first = next(inside, None)
            return first is not None and (
                " ".join(first[4].split()) == " ".join(text.split()) or next(inside, None) is not None
            )

        result.append([cell for cell in cells if not encloses_activities(cell)])
    return {"text": page.extract_text() or "", "tables": result}


with pdfplumber.open(io.BytesIO(sys.stdin.buffer.read())) as doc:
    json.dump([extract(page) for page in doc.pages], sys.stdout, ensure_ascii=False)
