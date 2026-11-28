# TISAKA Support Portal

Responsive customer and support-team portal for TISAKA.

## Preview

Install dependencies with `npm install`, then run `npm run dev`. Use **Raise a ticket**, **Create an account**, password sign-in, and password reset to explore the preview. Preview email codes use `246810`.

With `app-config.js` left in preview mode, tickets and sign-in are simulated and changes live in browser memory. Signup and password reset use mock email codes in preview.

## AWS design

- Static web files in the existing S3 bucket, served over HTTPS through CloudFront.
- Python Lambda Function URL for ticket actions and custom email-code authentication, with no API Gateway.
- SES for verification codes and notifications; DynamoDB on-demand for password hashes, profiles, tickets, and messages.

This design avoids API Gateway and Cognito. Lambda Function URLs have no endpoint fee, and DynamoDB on-demand has no provisioned-capacity floor. Passwords are stored as Argon2id hashes; six-digit codes are single-use and expire after 10 minutes. See [the auth design](backend/auth-design.md).

Guest tickets can be created without sign-in, and guest ticket lookup is disabled for now. SES requires a verified sender identity. A TISAKA domain with DKIM/SPF is recommended for reliable production email.

Backend setup notes are in [backend/README.md](backend/README.md). No AWS resources have been deployed yet.
