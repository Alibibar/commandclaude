import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
// Node and Git report the physical cwd on macOS, where /var is a symlink.
process.env.TMPDIR = realpathSync(tmpdir());
