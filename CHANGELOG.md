# Changelog

## 1.0.0

The first release.

### Added

- Sign in with Cal.com. Connect your MONEI account with Connect with MONEI or with an API key, in live or test mode.
- Turn on payments for each personal event type, with its own price, payment methods and refund rule. The booker can pay with a card, Bizum, Apple Pay or Google Pay.
- Send the booker a payment link by email. The connector confirms the booking when it is paid, and declines it when it is not paid within 2 hours or by its start.
- Let the booker try again when a payment fails. The pages for the booker are in Spanish, Catalan, English, French or Portuguese.
- Refund a cancelled booking by the refund rule. A payment that comes in after the booking was declined or cancelled is refunded too.
- Keep the payment when a booking moves to another time in the same event type.
- See the payment state of recent bookings, copy the payment link of an unpaid one, and see which bookings need your attention.
- Turn off payments or disconnect. The event types go back as they were.
- Self-host the connector on AWS. Develop and run the test suites in Docker.
