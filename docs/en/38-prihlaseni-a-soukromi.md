---
title: Sign-in, security and personal data
summary: Passkeys, company account, security check and GDPR
category: Management
audience: admin
---
## Passkey
Add a passkey in **My account**. You then sign in with a fingerprint, face or PIN of the device, without a password and code. A passkey works only on the domain where it was made.

## Company account (SSO)
1. Create an OpenID Connect application at your provider (Microsoft Entra, Google, Keycloak…) and enter the return address shown in the settings.
2. Fill in the address of the provider, the ID and the secret.
3. Accounts are joined by the verified e-mail. Creating new accounts is off until you switch it on.

## Signed-in devices and acting as a user
You can sign anybody out in the list of devices. **Act as a user** shows the system through their eyes for an hour at most; it is not possible for administrators, and the audit log holds your name.

## Security check
Shows what is fine and what to repair: an administrator without a second factor, HTTPS, old keys, backups, certificates.

## Defence mode
Under a rush from few addresses it limits connections from one address on all stations for the chosen time. Only the network provider can stop a large attack on the line.

## Personal data
**Find a person** searches by IP address, e-mail or name. **Erase** removes the data; totals stay. The overview shows what is stored and for how long. Older backups hold the data until they expire.
