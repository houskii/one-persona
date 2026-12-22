"""Save an authorized web attachment to a new local file."""

from base64 import b64decode
from hashlib import sha256
import os
from tempfile import NamedTemporaryFile
import time


def download_attachment(query, chat, message, index, output, *, item=None):
    if output.exists() or output.is_symlink():
        raise FileExistsError(f"Attachment output {output} already exists")

    with NamedTemporaryFile(dir=output.parent, prefix=".persona-attachment-") as file:
        request = {"method": "attachment_open", "chat": chat, "message": message, "index": index}
        if item is not None:
            request["item"] = item
        opened = query(request)
        transfer = opened.get("transfer")
        if not isinstance(transfer, str) or not transfer:
            raise ValueError("invalid_attachment_transfer")
        hasher = sha256()
        offset = 0
        expected = None
        try:
            while True:
                packet = query({"method": "attachment_read", "transfer": transfer, "offset": offset})
                if packet.get("state") == "preparing" and expected is None:
                    time.sleep(0.3)
                    continue
                size, mime = packet.get("size"), packet.get("mime_type")
                if (
                    packet.get("state") != "ready" or type(packet.get("offset")) is not int or packet["offset"] != offset
                    or type(size) is not int or size < offset or not isinstance(mime, str)
                    or not isinstance(packet.get("chunk"), str)
                    or (expected is not None and expected != (size, mime))
                ):
                    raise ValueError("invalid_attachment_chunk")
                try:
                    data = b64decode(packet["chunk"], validate=True)
                except ValueError as error:
                    raise ValueError("invalid_attachment_chunk") from error
                if offset + len(data) > size or (offset < size and not data):
                    raise ValueError("invalid_attachment_chunk")
                expected = size, mime
                file.write(data)
                hasher.update(data)
                offset += len(data)
                if offset == size:
                    break
        finally:
            try:
                query({"method": "attachment_close", "transfer": transfer})
            except (OSError, ValueError):
                pass
        file.flush()
        os.link(file.name, output)

    return {"path": str(output), "size": size, "mime_type": mime, "sha256": hasher.hexdigest()}
