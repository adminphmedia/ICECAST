---
title: Test environment
summary: Try changes aside and then move them to the live broadcast
category: Management
audience: admin
---
A second installation next to the live one. You can change anything in it and listeners notice nothing.

## What is different
- No message, e-mail or payment leaves it. The page shows what the server stopped.
- A **Test environment** bar is always visible at the top.
- It has its own database, ports and passwords.

## Turning it on
1. Run `./install-test.sh` on the server. It can run on the same computer, on another one it is safer.
2. In the live environment, create an API key with the rights to read and change stations.
3. In the test one, open **Test environment** and enter the address of the live one and the key.

## Working with it
1. **Load from live** copies the settings of the chosen stations. You see a preview first.
2. Change what you need and listen to the result.
3. **Move to live** shows what will change and does it after you confirm.

Outputs to the servers of others are left out, so that a test does not start broadcasting elsewhere. The move is written to the change history of the live environment and can be undone. A change of outputs or processing briefly disconnects listeners.
