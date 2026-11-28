# TISAKA custom authentication proposal

This is the deployed authentication design. SES sender verification and production access are still pending.

## Low-cost custom flow

- Static site on S3, served over HTTPS through CloudFront.
- Public Lambda Function URL; no API Gateway.
- Users sign in with an email address and password. Python Lambda sends single-use email codes through SES for signup verification and password reset.
- DynamoDB on-demand stores customer profiles, tickets, messages, OTP challenges, and hashed session tokens.
- New profiles start with the `customer` role. Admin access is restricted to an explicit server-side allowlist or admin role; a browser cannot grant itself staff access.

OTP challenges use Python's cryptographic `secrets` module, expire after 10 minutes, allow at most five verification attempts, and are single-use. Store an HMAC of each code rather than the code itself. Rate-limit sends and attempts by email and source IP, return generic responses to reduce account enumeration, and never log OTP values or session tokens. Session tokens should be high entropy, stored as hashes in DynamoDB with an expiry, and sent only over HTTPS.

## Password choice

Passwords are hashed with Argon2id and are never stored in plaintext. Login and code requests are rate-limited. Resetting the password invalidates previous sessions. The six-digit code is used only for signup verification and password reset; it is not part of normal login.

## Email setup

SES requires a verified sender identity. A TISAKA domain with DKIM is the recommended production sender. Verifying `info.tisakacv@gmail.com` may permit SES to send, but sending as a Gmail address through SES can fail domain authentication checks and hurt deliverability. The custom code flow cannot go live until a sender identity is available and SES is out of sandbox for real recipients.

## Cost notes

Lambda Function URLs have no endpoint fee; Lambda execution is billed normally. DynamoDB on-demand has no provisioned-capacity floor. SES charges by email volume. AWS Cognito Essentials currently lists a 10,000 monthly-active-user free tier, so custom auth may not lower the direct bill at small scale; it removes Cognito but adds custom security and maintenance work. Choose custom auth for control or a future scale/cost target, not because it is guaranteed to be cheaper at launch.
