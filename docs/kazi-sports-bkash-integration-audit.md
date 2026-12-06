# KAZI SPORTS ARENA --- bKash Integration Audit Report

**Date:** 6 December 2026\
**Integration:** bKash Tokenized Checkout PGW V2 (Non-Beta)\
**Environment verified:** Sandbox\
**Purpose:** Consolidated handover report, Claude Code read-only audit
prompt, and bKash team communication draft.

> This report consolidates the implementation and manual-verification
> evidence supplied in the conversation. It is not an independent
> inspection of the current repository. Claude Code should verify every
> item against the current codebase before treating it as confirmed.

------------------------------------------------------------------------

## 1. Integration overview

-   **Sandbox base URL:** `https://tokenized.sandbox.bka.sh/v2/`
-   **Production base URL:** `https://tokenized.pay.bka.sh/v2/`

  API               Method   Endpoint
  ----------------- -------- ------------------------------------------
  Grant Token       POST     `/tokenized-checkout/auth/grant-token`
  Refresh Token     POST     `/tokenized-checkout/auth/refresh-token`
  Create Payment    POST     `/tokenized-checkout/payment/create`
  Execute Payment   POST     `/tokenized-checkout/payment/execute`

The reported `id_token` lifetime is 3600 seconds (1 hour). The current
implementation reportedly refreshes around 55 minutes, with a maximum of
2 refreshes per hour.

## 2. Implementation and verification summary

The following statuses are based on the supplied verification report and
evidence. They must still be cross-checked against the current
repository.

  -----------------------------------------------------------------------------
  Area                    Reported status         Evidence / notes
  ----------------------- ----------------------- -----------------------------
  Grant Token API         PASS                    Sandbox response recorded;
                                                  HTTP 200, status `0000`

  Refresh Token           Implemented             Reported refresh handling;
                                                  verify current code and tests

  Create Payment API      PASS                    Sandbox response recorded;
                                                  HTTP 200

  Execute Payment API     PASS                    Sandbox response recorded;
                                                  HTTP 200

  Payment settlement      PASS                    A sandbox booking was
                                                  confirmed and marked paid

  API response logging    PASS                    Grant, Create and Execute
                                                  responses recorded

  MongoDB logging         PASS                    Records observed in
                                                  `bkashapilogs`

  Local disk logging      PASS                    `logs/bkash-2026-12-05.log`
                                                  supplied

  Sensitive-data          PASS                    Supplied report says
  redaction                                       credentials, tokens and
                                                  sensitive fields are redacted

  Super Admin log access  PASS                    Supplied report says access
                                                  is restricted to Super Admin

  TXT export              PASS                    Export file supplied

  Correlation ID          PASS                    Supplied report says
  filtering                                       correlation ID, invoice or
                                                  payment ID can be used
                                                  individually

  Automated tests         PASS                    51/51 tests passed across 5
                                                  focused test files

  TypeScript              PASS                    Reported clean
  -----------------------------------------------------------------------------

### Logging implementation details

The supplied verification report says:

-   Grant Token, Create Payment and Execute Payment responses are logged
    from the backend request/response path.
-   Disk logs are written under `logs/bkash-<date>.log`.
-   Sandbox logging is enabled by default; `BKASH_LOG=true/false` can
    override it.
-   MongoDB records are stored in the collection observed as
    `bkashapilogs`.
-   Sensitive values such as passwords, usernames, app keys/secrets,
    tokens, Authorization headers, signatures, hashes, PINs and
    payer/wallet information are redacted.
-   Request bodies are not persisted in MongoDB.
-   `GET /api/admin/bkash-logs` is reported to require a valid staff
    session and Super Admin authorization, with same-origin and
    rate-limit protections.
-   TXT export is available using `?format=txt`.
-   Filtering accepts exactly one of `correlationId`, `invoice` or
    `paymentId`; unscoped full dumps are rejected.
-   TXT sections are ordered: Grant Token, Create Payment, Execute
    Payment, Other.

**Important:** These are reported results, not a substitute for a fresh
code review. Verify the actual route guards, redaction implementation,
persistence behavior and export logic.

## 3. Successful sandbox transaction

A manual sandbox booking/payment was reportedly completed successfully.

  Field                         Recorded value
  ----------------------------- ----------------
  Booking reference             `KT-9AGNAW`
  Invoice                       `KT9AGNAW1`
  Amount                        ৳200
  Booking status                `CONFIRMED`
  Payment status                `PAID`
  Payment provider              `BKASH`
  Payment record status         `SUCCESS`
  Provider transaction status   `Completed`

The supplied evidence reports:

1.  **Grant Token:** HTTP 200, status `0000`, Successful.
2.  **Create Payment:** HTTP 200, transaction initiated.
3.  **Execute Payment:** HTTP 200, transaction completed.

The three API log records reportedly share the same correlation ID.
Sensitive values were redacted in the evidence.

## 4. QC evidence prepared

The following evidence was supplied and reviewed in the conversation:

-   MongoDB `bkashapilogs` collection showing the three API response
    records.
-   Disk log: `logs/bkash-2026-12-05.log`.
-   TXT export: `bkash-sandbox-transaction-log.txt`.
-   TXT export sections for Grant Token, Create Payment and Execute
    Payment, in the expected order.
-   HTTP 200 recorded for all three API calls.
-   Sensitive values redacted in the supplied export.

**Attachment for bKash QC:** `bkash-sandbox-transaction-log.txt`

Before sending, make sure the actual attachment is the redacted export
and does not contain live credentials, tokens, passwords, Authorization
headers or other secrets.

## 5. Merchant information prepared for bKash

  ----------------------------------------------------------------------------------
  Field                               Value
  ----------------------------------- ----------------------------------------------
  PGW Display Name                    KAZI SPORTS ARENA

  Business Email                      `kazisportsarena@gmail.com`

  Developer Email                     `moktubatjaman@gmail.com`

  Logo URL                            `https://kazisports.com/KAZISPORTSARENA.png`

  Merchant Wallet                     Use the merchant wallet number already
                                      provided directly to bKash
  ----------------------------------------------------------------------------------

The requested logo requirements were reported as:

-   HTTPS PNG image
-   128 × 128 pixels
-   Maximum file size 10 KB
-   Filename `KAZISPORTSARENA.png`

Confirm the publicly accessible logo meets these exact requirements
before relying on it for production onboarding.

## 6. Remaining work and items to confirm

These are next steps, not completed items:

1.  Send the redacted sandbox TXT evidence to the bKash team and request
    QC review.
2.  Ask whether the submitted log is sufficient or whether additional
    evidence is required.
3.  Ask for the next steps and expected timeline for QC approval and
    live credential issuance.
4.  Confirm the production activation procedure with bKash.
5.  Before production activation, verify production environment
    variables and ensure the callback URL uses the public HTTPS domain,
    not localhost.
6.  Confirm the logo URL meets bKash's exact size and file requirements.
7.  Only after bKash authorizes live access, follow their instructions
    for controlled production verification.

**Do not switch to live credentials or initiate a live payment until
bKash confirms QC approval and authorizes production access.**

### Localhost callback note

The supplied sandbox log contains a callback URL using
`http://localhost:3000/api/payments/bkash/callback`. This is expected
for a local sandbox test. It must not be used for a production payment
flow. Confirm the production callback configuration with bKash and the
application configuration before going live.

------------------------------------------------------------------------

## 7. Claude Code prompt --- read-only repository audit

Run Claude Code from the project root and provide this prompt:

``` text
You are reviewing the existing bKash Tokenized Checkout V2 integration
for KAZI SPORTS ARENA.

First, perform a READ-ONLY audit of the current repository.
Compare the implementation against the audit report provided below.

IMPORTANT RULES:
- Do not modify any files.
- Do not create or apply database migrations.
- Do not call real bKash APIs or initiate any payment.
- Do not expose or print secrets, tokens, passwords or credentials.
- Do not change unrelated booking or payment logic.
- Do not commit, push or deploy anything.
- Do not assume an item is complete just because this report says so.
- Verify each item against the actual current code and tests.
- Do not print secret values while inspecting environment configuration.

AUDIT SCOPE:
1. Grant Token and Refresh Token implementation.
2. Create Payment and Execute Payment implementation.
3. Token expiry and refresh handling.
4. Payment verification and booking settlement.
5. Duplicate callback / idempotency protection.
6. API response logging and sensitive-data redaction.
7. MongoDB and disk log persistence.
8. Super Admin-only log access and authorization.
9. TXT export and correlation ID filtering.
10. Sandbox vs production environment separation.
11. Callback URL configuration.
12. Error handling and failure scenarios.
13. Existing automated test coverage.

REPORTED MANUAL SANDBOX EVIDENCE:
- Booking KT-9AGNAW was successfully confirmed.
- Invoice KT9AGNAW1 was paid for ৳200.
- Grant Token, Create Payment and Execute Payment returned HTTP 200.
- MongoDB collection bkashapilogs contains all three API response logs.
- Disk log and Super Admin TXT export were verified.
- Sensitive fields were redacted.
- Supplied focused tests: 51/51 passed.
- Supplied TypeScript check: clean.

REQUIRED OUTPUT:
A. Executive summary.
B. PASS / PARTIAL / MISSING / BLOCKED status for each audit item.
C. Exact file paths and relevant functions supporting each finding.
D. Any security, payment, logging or production-readiness risks.
E. Tests that were actually run and their results.
F. What is safe to send to the bKash team now.
G. What must wait for bKash QC approval or live credentials.
H. A prioritized next-step checklist.

Do not make changes. Stop after producing the audit report.
```

## 8. Message to send to the bKash team

**Attachment:** `bkash-sandbox-transaction-log.txt`

``` text
Hello,

We have successfully completed a sandbox transaction using the
bKash Tokenized Checkout V2 integration for KAZI SPORTS ARENA.

As requested, I have attached the backend transaction log containing
the Grant Token, Create Payment and Execute Payment API responses.

Could you please review the attached log and confirm whether everything
is correct from your side?

Also, please let us know the next steps for QC approval and live
credential issuance. If any additional information or changes are
required, kindly let us know.

Merchant Information:

PGW Display Name: KAZI SPORTS ARENA
Business Email: kazisportsarena@gmail.com
Developer Email: moktubatjaman@gmail.com
Logo URL: https://kazisports.com/KAZISPORTSARENA.png

Thank you for your support.
```

## 9. Recommended next steps

1.  Run the Claude Code read-only audit and review any discrepancies.
2.  Send the redacted TXT export to bKash for QC.
3.  Wait for bKash's review and follow-up instructions.
4.  Resolve any requested changes only after understanding the scope.
5.  Configure production only after explicit QC approval and live-access
    authorization.

### Final status

Based on the supplied evidence, the sandbox integration and its QC
logging flow appear to have completed a successful manual verification.
The next external dependency is bKash's QC review and production
onboarding. A fresh repository audit is still recommended before
declaring the implementation production-ready.
