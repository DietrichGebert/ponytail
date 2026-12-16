// The band tests set a POSIX home, but Windows hands the flag path back with
// backslashes and a drive, so compare the normalized tail (#1375).
export default (actual, expected) => actual.replaceAll('\\', '/').endsWith(expected);
