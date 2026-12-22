/**
 * Shell-safe escaping for `adb shell input text <escaped>`.
 *
 * Remember: `adb shell input text <arg>` passes the joined string through
 * Android's remote `/system/bin/sh -c`, and then Android's `Input` command
 * converts `%s` into a literal space character.
 *
 * Therefore we:
 *  1. Reject non-ASCII printable strings for raw `input text` (caller routes to ADBKeyboard/Companion).
 *  2. Escape every POSIX/Android `sh` metacharacter with a leading backslash.
 *  3. Convert literal spaces into `%s` so `sh` never splits arguments.
 */

export function isAsciiPrintable(str) {
  return typeof str === 'string' && /^[\x20-\x7E]*$/.test(str);
}

const SHELL_SPECIAL_RE = /([\\'"$`;&|<>()*?[\]#~=!{}])/g;

export function escapeAdbInputText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  if (!isAsciiPrintable(text)) {
    throw new Error('escapeAdbInputText only supports printable ASCII characters');
  }
  // 1. Escape all shell metacharacters first (including backslash itself)
  const shellSafe = text.replace(SHELL_SPECIAL_RE, '\\$1');
  // 2. Encode spaces as %s for Android `input text`
  return shellSafe.replace(/ /g, '%s');
}
