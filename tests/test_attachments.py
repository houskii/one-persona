from base64 import b64encode
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from one_persona.plugins.im_shadow_lark.attachments import download_attachment


def packet(offset, chunk):
    return {
        "state": "ready",
        "size": 6,
        "mime_type": "application/octet-stream",
        "offset": offset,
        "chunk": b64encode(chunk).decode("ascii"),
    }


class AttachmentDownloadTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.output = Path(directory.name) / "attachment"
        self.closed = []

    def query(self, chunks):
        def respond(request):
            if request["method"] == "attachment_open":
                return {"transfer": "test"}
            if request["method"] == "attachment_read":
                return chunks(request["offset"])
            self.assertEqual(request["method"], "attachment_close")
            self.closed.append(request["transfer"])
            return {"closed": True}
        return respond

    def test_complete_transfer_publishes_verified_file(self):
        query = self.query(lambda offset: packet(offset, b"abc" if offset == 0 else b"def"))
        result = download_attachment(query, "1", "2", 1, self.output)
        self.assertEqual(self.output.read_bytes(), b"abcdef")
        self.assertEqual(result["sha256"], sha256(b"abcdef").hexdigest())
        self.assertEqual(self.closed, ["test"])
        self.assertEqual(list(self.output.parent.iterdir()), [self.output])

    def test_truncated_transfer_leaves_no_output(self):
        query = self.query(lambda offset: packet(offset, b"abc" if offset == 0 else b""))
        with self.assertRaisesRegex(ValueError, "invalid_attachment_chunk"):
            download_attachment(query, "1", "2", 1, self.output)
        self.assertEqual(self.closed, ["test"])
        self.assertFalse(list(self.output.parent.iterdir()))

    def test_file_created_during_transfer_is_preserved(self):
        def chunks(offset):
            self.output.write_bytes(b"existing")
            return packet(offset, b"abcdef")

        with self.assertRaises(FileExistsError):
            download_attachment(self.query(chunks), "1", "2", 1, self.output)
        self.assertEqual(self.output.read_bytes(), b"existing")
        self.assertEqual(self.closed, ["test"])
        self.assertEqual(list(self.output.parent.iterdir()), [self.output])
