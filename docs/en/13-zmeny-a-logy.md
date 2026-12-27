---
title: Applying changes and logs
summary: Draft, check, return to an older version and reading logs
category: Icecast
audience: admin
---
## From an edit to the broadcast
1. Edit the Icecast settings. They are saved to the draft and a bar with the number of changes appears at the bottom.
2. Click **Show changes** and check the difference.
3. Click **Apply**. The system checks the settings first and then Icecast loads them **without disconnecting listeners**.

Some mount options take effect only when the source connects next time.

Stations, sources and outputs have no draft. They are deployed right after saving.

## When a change fails
Invalid settings are not saved and you see which field is wrong. When the server itself refuses the settings, for example because a port is in use, the original ones keep running.

## Version history
Every use of *Apply* creates a version with the name of its author and a note. **Restore** loads an older version into the draft, and only **Apply** puts it to work.

## XML
You can download the configuration as `icecast.xml` or upload one from an old server. Outdated options are converted to the new ones, and the system lists what it could not convert. Passwords are hidden in the downloaded file unless you ask for them.

## Logs
| Log | What it contains |
|---|---|
| Error | start, sources, errors, warnings |
| Access | every finished connection |
| Playlist | changes of song titles |

The *Information* level is enough for everyday use. Turn on *Debug* only briefly, the log grows fast.
