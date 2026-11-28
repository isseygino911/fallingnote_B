"""Unit tests for reading a compressed MusicXML file."""
import tempfile
import unittest
import unittest.mock
import zipfile
from pathlib import Path

import make_score
from make_score import BadInput, read_mxl

CONTAINER = '<container><rootfiles><rootfile full-path="{}"/></rootfiles></container>'


def write_mxl(directory: str, files: dict[str, str]) -> Path:
    mxl = Path(directory) / "score.mxl"
    with zipfile.ZipFile(mxl, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return mxl


class ReadMxlTest(unittest.TestCase):
    def test_returns_the_file_the_container_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            mxl = write_mxl(tmp, {
                "META-INF/container.xml": CONTAINER.format("sub/main.xml"),
                "other.xml": "<other/>",
                "sub/main.xml": "<score-partwise/>",
            })
            self.assertEqual(read_mxl(mxl), b"<score-partwise/>")

    def test_rejects_a_file_that_is_not_a_zip(self):
        with tempfile.TemporaryDirectory() as tmp:
            mxl = Path(tmp) / "score.mxl"
            mxl.write_bytes(b"not a zip")
            with self.assertRaises(BadInput):
                read_mxl(mxl)

    def test_rejects_an_archive_without_a_container(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(BadInput):
                read_mxl(write_mxl(tmp, {"score.xml": "<score-partwise/>"}))

    def test_rejects_a_root_file_over_the_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            mxl = write_mxl(tmp, {
                "META-INF/container.xml": CONTAINER.format("main.xml"),
                "main.xml": "<score-partwise/>" + " " * 10,
            })
            with unittest.mock.patch.object(make_score, "MAX_SCORE_BYTES", 20):
                with self.assertRaises(BadInput):
                    read_mxl(mxl)

    def test_rejects_a_container_over_the_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            mxl = write_mxl(tmp, {"META-INF/container.xml": CONTAINER.format("main.xml"), "main.xml": "<a/>"})
            with unittest.mock.patch.object(make_score, "MAX_CONTAINER_BYTES", 20):
                with self.assertRaises(BadInput):
                    read_mxl(mxl)

    def test_rejects_a_container_that_names_no_root_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            mxl = write_mxl(tmp, {"META-INF/container.xml": "<container><rootfiles/></container>"})
            with self.assertRaises(BadInput):
                read_mxl(mxl)


if __name__ == "__main__":
    unittest.main()
