// File extensions of binary files, checked before a NUL sniff (the sniff is the backstop). No imports: any hook module can use it.
export const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.tiff', '.tif', '.webp', '.avif', '.heic',
  '.pdf', '.psd', '.ai', '.sketch',
  '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.jar', '.war',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.obj', '.class', '.wasm', '.node',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.db', '.sqlite', '.sqlite3', '.mdb',
  '.pyc', '.pyo', '.dat', '.iso', '.dmg', '.pkg', '.deb', '.rpm',
]);
