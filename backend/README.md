# TISAKA ticketing backend

The selected backend is custom Python authentication in Lambda, SES email codes, and DynamoDB. It uses a Lambda Function URL directly and does not require API Gateway or Cognito.

## Design

- Email and password for sign-in. Signup and password reset use a six-digit email code that expires after 10 minutes, allows up to five attempts, and is single-use.
- Argon2id password hashes and random, opaque eight-hour sessions. A password reset invalidates existing sessions.
- Lambda Function URL handles ticket creation, lists/details, staff status updates, replies, and authentication.
- DynamoDB on-demand table with TTL cleanup. Signed-in customers see tickets created while signed in; guests can submit tickets but cannot track them in this version.
- SES sends verification/reset codes and support/customer notifications. Sender identity must be verified in the same AWS Region. SES sandbox accounts can only deliver to verified recipients.
- The initial admin role is assigned to the configured `AdminEmail` when that address signs up.

## Deployed AWS resources

- Region: `ap-southeast-2`
- CloudFormation stack: `tisaka-ticketing-v2`
- Site: [https://d6dvlmmegn64x.cloudfront.net](https://d6dvlmmegn64x.cloudfront.net)
- Lambda Function URL: `https://lpalgb3xsqjixcracsxtzivefa0pwvth.lambda-url.ap-southeast-2.on.aws/`
- DynamoDB table: `tisaka-support-tickets-v2`
- Existing S3 bucket: `tisaka-ticketing-system`; site files are in `site/`, and the Lambda archive is in the private `_artifacts/` prefix.

The S3 bucket remains private. CloudFront Origin Access Control can read only objects under `site/*`; the bucket's public-access block remains enabled.

## Remaining email setup

SES has sent a verification message for `info.tisakacv@gmail.com`. Open that mailbox and click AWS's verification link. The SES production-access request was submitted and is pending review. Until AWS approves it, the account can send only to verified recipient addresses. A TISAKA sending domain with DKIM is recommended when it is available.

## Future updates

The deployed stack is defined in `cloudformation.yaml`. Keep the current `OtpPepper` when updating the stack so existing verification challenges remain valid. The live API URL is configured in the root `app-config.js`; upload updated site files under the S3 `site/` prefix.

The Function URL uses public invocation, so Lambda validates opaque session tokens and authorizes admin/customer actions itself. Guest ticket creation is rate-limited per source IP and normalized email, and the form has a honeypot field. CORS restricts browser origins; it is not an authentication control. Public endpoints should be monitored for abuse.

## Routes

- `POST /auth/signup/start`, `POST /auth/signup/verify` — request and confirm signup code
- `POST /auth/login` — email and password login
- `POST /auth/reset/start`, `POST /auth/reset/verify` — request and confirm password reset
- `GET /auth/me`, `PATCH /auth/me`, `POST /auth/password`, `POST /auth/logout` — session, profile, and password operations
- `GET /health` — health check
- `POST /tickets` — guest or signed-in ticket creation
- `GET /tickets` — signed-in customer's tickets, or admin queue
- `GET /tickets/{id}` — owner or admin ticket details
- `GET /tickets/{id}/messages` and `POST /tickets/{id}/messages` — authenticated conversation
- `PATCH /tickets/{id}` — admin status/assignee update

## Costs

Lambda Function URLs have no endpoint charge; Lambda requests and compute still bill normally. DynamoDB uses on-demand billing, so there is no provisioned-capacity floor. SES is charged by email volume. Custom auth has more code and operational responsibility than Cognito; compare the actual expected costs before production rollout. Charges depend on Region, requests, storage, messages, logs, free-tier eligibility, and AWS account settings.
