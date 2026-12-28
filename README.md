<p align="center">
  <a href="https://monei.com">
    <img src="https://assets.monei.com/images/logo.svg" alt="MONEI" width="200" />
  </a>
</p>

<h3 align="center">MONEI for Cal.com</h3>

<p align="center">
  Take payment for your Cal.com bookings with Bizum, cards, Apple Pay and Google Pay.
  <br />
  <a href="https://docs.monei.com/bookings/cal-com/"><strong>Documentation &rarr;</strong></a>
  <br />
  <br />
  <a href="https://github.com/MONEI/MONEI-Calcom/actions/workflows/ci.yaml"><img src="https://github.com/MONEI/MONEI-Calcom/actions/workflows/ci.yaml/badge.svg" alt="CI" /></a>
  <a href="https://opensource.org/license/MIT"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/MONEI/MONEI-Calcom/releases"><img src="https://img.shields.io/github/v/release/MONEI/MONEI-Calcom?include_prereleases&label=version" alt="Version" /></a>
</p>

---

> The connector that MONEI hosts is not available yet.

## Overview

[MONEI](https://monei.com) is a Payment Institution licensed by the Banco de Espa&ntilde;a (reg. #6911), providing API-first payment infrastructure for online and in-store commerce across Spain and Europe.

[Cal.com](https://cal.com) is a scheduling tool. This connector takes the payment for the event types that you choose:

1. A new booking holds its time and waits. MONEI sends the booker a payment link by email.
2. The booker pays on the MONEI payment page. The connector then confirms the booking in Cal.com.
3. When the booking is not paid in time, the connector declines it, and the time is free again.
4. When a paid booking is cancelled, the refund rule of the event type decides if the booker gets the money back.

The connector uses the [Cal.com API v2](https://cal.com/docs/api-reference/v2/introduction) and the MONEI API. It identifies itself to both with a User-Agent that starts with `MONEI/Calcom/<version>`.

## Hosting

MONEI will host the connector at `https://calcom.monei.com`. To host it yourself, deploy your own AWS stack (see [Self-hosting](#self-hosting)).

## Connect

You need a Cal.com account with a personal event type, and a MONEI account. Live keys are available after MONEI approves the account. Until then, connect in test mode.

1. Open the connector and select **Sign in with Cal.com**. Allow the access, then select **Continue**.
2. Connect your MONEI account in one of these ways:
   - Select **Live** or **Test**, then **Connect with MONEI**. Approve the access in MONEI. MONEI creates an API key for the connector.
   - Select **Paste an API key**. Enter a `pk_live_` or `pk_test_` key and select **Save key**. The key sets the mode. You cannot paste another type of key.

The connector encrypts the Cal.com tokens and the MONEI key. A session lasts 12 hours. To open the page again, sign in with Cal.com.

## Take payments

1. In **Event types**, select **Turn on payments** for an event type.
2. Set the price, the currency, the payment methods and the refund rule: a refund until 0 to 720 hours before the start, or no refund.

The connector then changes three things in the event type: it turns on **Requires confirmation**, adds one line with the price to the description, and adds a webhook. It looks at these about once an hour and puts them back when they changed. **Turn off** and **Disconnect** put the event type back as it was and keep your own changes to the description.

**Recent bookings** shows the payment state of each booking, and what you must do when a link was not sent or a refund failed.

A booking that moves to another time in the same event type keeps its payment. A booking that moves to another event type counts as cancelled, and the new one needs its own payment when payments are on there.

The [merchant guide](https://docs.monei.com/bookings/cal-com/) has all the details.

## Limits

- **Your own personal event types only.** Not team event types, event types with seats, recurring ones, ones that have a price or a payment app in Cal.com, or ones that do not require the email address of the booker.
- **2 hours to pay**, or until the start of the booking when that is sooner.
- **At most 10 payments for a booking**, reschedules included.
- **At most 100 payment links a day** for a Cal.com account, and 20 a day to one email address in live mode. Above a limit, the connector declines the new booking. A day starts at 00:00 UTC.
- **Card, Bizum, Apple Pay and Google Pay**, in EUR, USD, GBP, CHF, SEK, DKK or PLN. Bizum works in EUR only. The methods and the currency must be active in your MONEI account.
- **In test mode, MONEI sends the link only to the admin of your MONEI account.** Other bookers cannot pay, and their bookings are declined.
- **To accept a booking without an online payment**, for example for cash, confirm it in Cal.com before the time to pay ends. It then stays confirmed, and the booker can still pay online until that time ends. If the booker moves it to another time before then, confirm it again. A booking that you move yourself also stays confirmed, even when nobody pays.
- **Cancel a booking, do not delete it.** The connector does not refund a confirmed booking that you delete.
- **The refund rule also applies when you cancel.** To give the money back outside the rule, refund the payment in the MONEI Dashboard.
- **After a reschedule, the last time for a refund is the earlier one** of the old and the new booking, also when you move the booking yourself. You can still refund it yourself, as above.
- **A refund can take up to a day when payments are off.** This is so after you turn them off or disconnect, and when the connector turned them off because the event type cannot take payments any more.
- **One MONEI account for each Cal.com account.** You can change the account or the mode only when no booking or refund is open.
- **Keep the MONEI API key after a disconnect**, until your last paid booking is over. The connector needs it for refunds. It keeps its access to Cal.com and the data of the connection for 30 days, or longer while a booking or a refund is open.
- **Revoke old MONEI keys yourself.** Each Connect with MONEI creates a new API key named "Cal.com". The connector cannot revoke keys.
- **The settings page is in English.** The payment email and our pages for the booker are in Spanish, Catalan, English, French or Portuguese.

## Self-hosting

A connector on your own host has these differences:

- **Connect with MONEI does not work.** It works only on `calcom.monei.com`. Select **Paste an API key** and use a `pk_live_` or `pk_test_` key.
- **You need your own Cal.com OAuth client.**
- **It works with accounts on `app.cal.com` only**, not with a Cal.com that you host yourself.

### Prepare

1. Choose a public hostname and make sure that you can edit its DNS records. Cal.com and MONEI send their webhooks and callbacks to it. Request a public ACM certificate for it in `us-east-1`.
2. Create a [Cal.com OAuth client](https://cal.com/docs/api-reference/v2/oauth) with a client secret, the redirect URI `<PUBLIC_BASE_URL>/api/oauth/calcom/callback`, and the scopes `PROFILE_READ`, `EVENT_TYPE_READ`, `EVENT_TYPE_WRITE`, `BOOKING_READ` and `BOOKING_WRITE`. Cal.com reviews each client. Until it is approved, only the account that owns the client can sign in.
3. In the deployment region, have an SNS topic that permits CloudWatch to publish. The stack sends its alarm there. The alarm fires on log lines with `level: critical`, for example a refund that failed.
4. In the deployment region, create these SSM parameters as `SecureString`, with the AWS-managed SSM key. The Lambda functions read them at run time.

| Parameter | Value |
| --- | --- |
| `/calcom-monei/<stage>/encryption-key` | A random 32-byte value in unpadded base64url. It encrypts the saved tokens and keys, and signs the sessions. Keep the same value: with a new one, the connector cannot read what it saved |
| `/calcom-monei/<stage>/calcom-client-secret` | The secret of your Cal.com OAuth client |

### Deploy

The stack `calcom-monei-<stage>` uses Lambda, IAM, API Gateway, DynamoDB, S3, CloudFront, CloudWatch and EventBridge. The deployer needs permission to create it, to upload the UI to S3 and to invalidate the CloudFront cache. The default region is `eu-west-1`; `AWS_DEFAULT_REGION` changes it. Do not name a stage `local`.

The deployment reads these variables. For CodeBuild with `buildspec.yml`, set `STAGE` to `dev` or `prod`, and store the values as SSM `String` parameters under `/calcom-monei/<stage>/`. A missing parameter stops the build. For a manual deployment, export the variables.

| Variable | Parameter suffix | Value |
| --- | --- | --- |
| `APP_DOMAIN` | `domain` | The hostname of the app, covered by the certificate |
| `APP_CERTIFICATE_ARN` | `certificate-arn` | The ARN of the ACM certificate in `us-east-1` |
| `PUBLIC_BASE_URL` | `public-base-url` | The HTTPS origin of the app with no path, such as `https://bookings.example.com` |
| `ALARM_TOPIC_ARN` | `alarm-topic-arn` | The SNS topic for the alarm. Without it, the deployment fails |
| `CALCOM_CLIENT_ID` | `calcom-client-id` | The id of your Cal.com OAuth client |
| `DEADLINE_MINUTES` | `deadline-minutes`, read for `dev` only | The time to pay. The default is 120, and a stage named `prod` accepts only that. The price line and the settings page always say 2 hours |
| `MONEI_CONNECT_URL` | `connect-url`, read for `dev` only | The origin of Connect with MONEI. Use `https://oauth.monei.com`, the default of every stage except `dev` |

Without a correct `PUBLIC_BASE_URL` and `CALCOM_CLIENT_ID`, the deployment can end with no error, but the app does not start.

For a manual deployment, use Node.js 26 and the AWS CLI:

```sh
npm install --global corepack@0.36.0
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm --dir service exec osls deploy --stage prod
pnpm build:ui
```

1. Upload `service/ui/dist` to the bucket in the stack output `UiBucketName`. Upload `index.html` last, with `Cache-Control: no-cache`.
2. Invalidate `/` and `/index.html` on the distribution in `UiDistributionId`.
3. Point the hostname to `UiDistributionDomain`.
4. Open `<PUBLIC_BASE_URL>/` and sign in with Cal.com.

When you delete the stack, the DynamoDB table `calcom-monei-<stage>` stays.

## Support

- Merchant help: [documentation](https://docs.monei.com/bookings/cal-com/) and [MONEI support](https://docs.monei.com/contact-support/).
- Bugs in the connector: open a [GitHub issue](https://github.com/MONEI/MONEI-Calcom/issues). Do not put API keys, tokens or booker data in an issue.

## Development

See the Docker commands and test setup in [CONTRIBUTING.md](CONTRIBUTING.md).

### End-to-end tests

The specs in `e2e/specs` run against a deployed connector, with a Cal.com test account and a MONEI account in test mode. They book, cancel and reschedule with the Cal.com API, and pay with a test card on the MONEI payment page in headless Chromium. Each spec makes its own event type and deletes it at the end.

1. Copy `e2e/.env.example` to `e2e/.env` and fill it in.
2. In a browser, sign in to the connector with the Cal.com test account, and use Connect with MONEI in **Test** mode. The specs do not do these two steps, and they never read a cookie.
3. Set `E2E_MERCHANT_COMMAND` to a program that works in that browser. It gets two arguments and prints one JSON value:
   - `read <path>`: a GET of this path of the app, with the session of the browser. It prints the body.
   - `run <expression>`: opens the settings page in a new tab and evaluates the JavaScript expression there. It prints `{"value": …}` with the result of its promise, or `{"error": "<message>"}`.
4. Run them from `e2e`:

```sh
pnpm exec playwright install chromium
pnpm exec playwright test --grep-invert "drift check|gets seats"
```

Without `--grep-invert`, the run takes over an hour, because the sweep looks for a changed event type only once an hour. The disconnect spec ends the connection, so it runs only with `E2E_DISCONNECT=1`: run it alone and last, then do step 2 again. It turns off every event type of the connection. The connector must have a `DEADLINE_MINUTES` of 15.

The session of the settings page ends after 12 hours. When the specs fail with `The merchant's browser did not finish the "read"`, open the connector in that browser and sign in with Cal.com again. The connection and its MONEI key stay.

A full run sends 9 payment links, all to `E2E_BOOKER_EMAIL`. The connector sends at most 100 a day.

## License

[MIT](LICENSE)
