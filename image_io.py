"""Check image type and decoded size without modifying the file."""

from dataclasses import dataclass, asdict
import hashlib
from io import BytesIO
import re

from PIL import Image

MAX_BYTES = 20 * 1024**2
MAX_PIXELS = 40_000_000
FORMATS = {"PNG": "png", "JPEG": "jpeg", "WEBP": "webp"}


@dataclass(frozen=True)
class Picture:
    sha256: str
    size: int
    format: str

    def __post_init__(self):
        if (
            not re.fullmatch(r"[0-9a-f]{64}", self.sha256)
            or self.format not in FORMATS.values()
            or type(self.size) is not int
            or not 0 < self.size <= MAX_BYTES
        ):
            raise ValueError("Invalid image metadata or size limit exceeded")

    @classmethod
    def inspect(cls, data):
        if not 0 < len(data) <= MAX_BYTES:
            raise ValueError("Image must be between 1 byte and 20 MiB")
        try:
            with Image.open(BytesIO(data), formats=list(FORMATS)) as image:
                if image.width * image.height > MAX_PIXELS or getattr(
                    image, "is_animated", False
                ):
                    raise ValueError("Use a static image up to 40 megapixels")
                fmt = FORMATS[image.format]
                image.verify()
            # Some decoders defer validation until the pixel data is actually read.
            with Image.open(BytesIO(data), formats=list(FORMATS)) as image:
                image.load()
        except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
            raise ValueError(
                "Unreadable image. Use a static PNG, JPEG or WebP"
            ) from exc
        return cls(hashlib.sha256(data).hexdigest(), len(data), fmt)

    def meta(self):
        return asdict(self)
