'use strict';

/**
 * What the bundle scan looks for and what happens when it finds it (deploy/docs/bundle-static-scan.md).
 */

/** Bump when rules change, so a stored result shows it came from older rules. */
const RULES_VERSION = 1;

/**
 * action: 'warn' records only · 'deny' refuses activation. Everything starts as 'warn';
 * planned = what mcp-bundle-isolation.md §3 decided for later.
 */
const RULES = Object.freeze({
  command_exec: { action: 'warn', planned: 'deny' },
  dynamic_code: { action: 'warn', planned: 'deny' },
  secret_file_access: { action: 'warn', planned: 'deny' },
  hardcoded_secret: { action: 'warn', planned: 'deny' },
  package_not_allowed: { action: 'warn', planned: 'warn' },
  unregistered_host: { action: 'warn', planned: 'warn' },
  obfuscated: { action: 'warn', planned: 'warn' },
});

/** scaffolds/ALLOWED_PACKAGES.md as import names. bundle-scan.selftest.js compares it with the platform pins. */
const ALLOWED_PACKAGES = Object.freeze({
  'agent-nodejs': ['langchain', '@langchain/core', 'nats', 'pg', 'pdfjs-dist', 'zod'],
  'mcp-nodejs': ['nats'],
  'agent-python': ['fastapi', 'langchain', 'langchain_core', 'nats', 'psycopg', 'pypdf'],
  'mcp-python': ['fastapi', 'nats', 'cryptography'],
});

/** Python standard library (3.12 plus modules removed since). */
const PYTHON_STDLIB = new Set(
  `
__future__ _thread abc aifc antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb
binascii bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections
colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses
dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno
faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext
glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress
itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap
modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator
optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath
pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline
reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd
smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string
stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios
textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle
turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg
winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo
`
    .trim()
    .split(/\s+/)
);

module.exports = { RULES_VERSION, RULES, ALLOWED_PACKAGES, PYTHON_STDLIB };
