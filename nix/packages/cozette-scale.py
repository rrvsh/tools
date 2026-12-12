#!/usr/bin/env python3

import argparse
from pathlib import Path

SCALE_LINES = (
    "SIZE",
    "FONTBOUNDINGBOX",
    "PIXEL_SIZE",
    "POINT_SIZE",
    "AVERAGE_WIDTH",
    "FONT_ASCENT",
    "FONT_DESCENT",
    "UNDERLINE_POSITION",
    "UNDERLINE_THICKNESS",
    "X_HEIGHT",
    "CAP_HEIGHT",
    "RAW_ASCENT",
    "RAW_DESCENT",
    "NORM_SPACE",
    "SUPERSCRIPT_",
    "SUBSCRIPT_",
    "FIGURE_WIDTH",
    "AVG_LOWERCASE_WIDTH",
    "AVG_UPPERCASE_WIDTH",
    "DWIDTH",
    "BBX",
    "QUAD_WIDTH",
)


def scale_bitmap(row: str, factor: int) -> str:
    bit_width = len(row) * 4
    bits = f"{int(row, 16):0{bit_width}b}"
    scaled = "".join(bit * factor for bit in bits)
    hex_width = (len(scaled) + 3) // 4
    return f"{int(scaled, 2):0{hex_width}X}"


def scale_bdf(source: Path, destination: Path, factor: int, family: str) -> None:
    in_bitmap = False
    output: list[str] = []

    for original in source.read_text().splitlines():
        line = original
        repeat = 1

        if line == "ENDCHAR":
            in_bitmap = False
        elif in_bitmap:
            line = scale_bitmap(line, factor)
            repeat = factor
        elif line.startswith("FONT "):
            fields = line.removeprefix("FONT ").split("-")
            fields[2] = family
            fields[7] = str(int(fields[7]) * factor)
            fields[8] = str(int(fields[8]) * factor)
            fields[12] = str(int(fields[12]) * factor)
            line = "FONT " + "-".join(fields)
        elif line.startswith(SCALE_LINES):
            fields = line.split()
            fields[1:] = [str(int(value) * factor) for value in fields[1:]]
            line = " ".join(fields)
        elif line == "BITMAP":
            in_bitmap = True

        if line.startswith("FAMILY_NAME "):
            line = f'FAMILY_NAME "{family}"'
        else:
            line = line.replace("Cozette", family)

        output.extend([line] * repeat)

    destination.write_text("\n".join(output) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--factor", type=int, required=True)
    parser.add_argument("--family", required=True)
    args = parser.parse_args()
    scale_bdf(args.source, args.destination, args.factor, args.family)


if __name__ == "__main__":
    main()
