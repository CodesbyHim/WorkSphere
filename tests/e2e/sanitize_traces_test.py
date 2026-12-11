import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from sanitize_traces import sanitize_json_lines, sanitize_trace_archive


class TraceSanitizerTests(unittest.TestCase):
    def test_keeps_only_safe_nested_metadata_and_redacts_unknown_records(self):
        canary = "synthetic-credential-canary"
        records = [
            {
                "type": "resource-snapshot",
                "url": f"https://user:{canary}@example.test/private/{canary}?token={canary}",
                "snapshot": {
                    "request": {
                        "method": "POST",
                        "url": f"https://example.test/{canary}?password={canary}",
                        "redirectedUrl": "http://127.0.0.1:4400/private/path?token=secret",
                        "headers": {"Authorization": f"Bearer {canary}"},
                        "postData": {"text": canary},
                        "unexpected": canary,
                    },
                    "response": {
                        "status": 201,
                        "cookies": [{"value": canary}],
                    },
                },
                "message": canary,
            },
            {
                "type": {"unexpected": "record"},
                "freeText": canary,
                "nestedUnknown": {"token": canary},
            },
        ]

        sanitized = sanitize_json_lines(
            "\n".join(json.dumps(item) for item in records).encode()
        ).decode()

        self.assertNotIn(canary, sanitized)
        self.assertNotIn("authorization", sanitized.lower())
        self.assertNotIn("private", sanitized)
        self.assertNotIn("password", sanitized.lower())
        self.assertIn('"status":201', sanitized)
        self.assertIn('"method":"POST"', sanitized)
        self.assertIn('"type":"other"', sanitized)
        self.assertIn('"url":"[redacted-url]"', sanitized)
        self.assertIn('"redirectedUrl":"http://127.0.0.1:4400"', sanitized)

    def test_discards_unsupported_archive_members(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "trace.zip"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr(
                    "synthetic-credential.trace",
                    json.dumps({"type": "after", "result": {"status": 201}}) + "\n",
                )
                archive.writestr(
                    "synthetic-credential.network",
                    json.dumps({"type": "resource-content", "body": "canary"}) + "\n",
                )
                archive.writestr("unexpected.txt", "synthetic-secret")
                archive.writestr("resources/response.json", '{"token":"canary"}')
                archive.writestr("screencast/page.jpeg", b"synthetic-image")
                archive.writestr("storage-state.json", '{"cookies":["canary"]}')

            destination = sanitize_trace_archive(source)

            with zipfile.ZipFile(destination) as archive:
                self.assertEqual(
                    set(archive.namelist()), {"trace-001.trace", "trace-001.network"}
                )
                data = b"".join(archive.read(name) for name in archive.namelist())
                self.assertNotIn(b"canary", data)
                self.assertIn(b'"status":201', data)

    def test_malformed_trace_removes_partial_or_stale_output(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "trace.zip"
            destination = Path(directory) / "trace-sanitized.zip"
            destination.write_bytes(b"stale sanitized output")
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("1-trace.trace", '{"type":"before"}\n{malformed\n')

            with self.assertRaisesRegex(ValueError, "Malformed trace record"):
                sanitize_trace_archive(source)

            self.assertFalse(destination.exists())
            self.assertEqual(
                {path.name for path in Path(directory).iterdir()},
                {"trace.zip"},
            )

    def test_rejects_non_object_trace_records(self):
        with self.assertRaisesRegex(ValueError, "Malformed trace record on line 1"):
            sanitize_json_lines(b'["unexpected", "record"]\n')


if __name__ == "__main__":
    unittest.main()
