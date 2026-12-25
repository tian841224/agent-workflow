// Preloaded into a hook process (NODE_OPTIONS=--require) to write down every path it hands to the file system or to git, one
// `<call>\t<path>` a line. A path on `host.invalid` is recorded and reported missing, so no test ever reaches the network.
// PATH_RECORDER_LINK names a link that reads as leading to that host, which a test may not be allowed to create on Windows.
// PATH_RECORDER_TARGET is the text it reads as, instead of a plain share there.
// PATH_RECORDER_MAPPED names a directory that stands for a drive mapped to that host: it opens, and its real path is there.
const fs = require("node:fs");
const child = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const { basename, dirname, join, resolve } = require("node:path");

const { appendFileSync } = fs;
const NETWORK = /host\.invalid/i;
const { PATH_RECORDER_LINK: link, PATH_RECORDER_TARGET: target = "\\\\host.invalid\\share", PATH_RECORDER_MAPPED: mapped } = process.env;
// Git names a directory by its long name, also when the test reached it by a short one (`RUNNER~1`), so the link goes by both.
const links = link ? [resolve(link), join(fs.realpathSync.native(dirname(link)), basename(link))].map((path) => path.toLowerCase()) : [];
const note = (call, path) => appendFileSync(process.env.PATH_RECORDER_LOG, `${call}\t${path}\n`);

function recorded(call, original) {
  return function (path, ...rest) {
    if (typeof path !== "string") return original.call(this, path, ...rest);
    note(call, path);
    if (call === "readlinkSync" && links.includes(resolve(path).toLowerCase())) return target;
    if (!NETWORK.test(path)) {
      const result = original.call(this, path, ...rest);
      return call === "realpathSync.native" && mapped && result.toLowerCase().startsWith(mapped.toLowerCase()) ? `\\\\host.invalid\\share${result.slice(mapped.length)}` : result;
    }
    if (call === "existsSync") return false;
    if (rest[0]?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  };
}

const { native } = fs.realpathSync;
for (const call of ["existsSync", "lstatSync", "statSync", "readlinkSync", "realpathSync", "readFileSync", "readdirSync", "openSync"]) fs[call] = recorded(call, fs[call]);
fs.realpathSync.native = recorded("realpathSync.native", native);
const { spawnSync } = child;
child.spawnSync = function (command, args, options) {
  for (const arg of Array.isArray(args) ? args : []) note(command, arg);
  return Array.isArray(args) && args.some((arg) => NETWORK.test(arg)) ? { status: 128, stdout: "", stderr: "", signal: null } : spawnSync.call(this, command, args, options);
};
syncBuiltinESMExports();
