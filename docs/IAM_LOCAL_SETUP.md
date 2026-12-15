# Running IACMS against a local IAM

_For IACMS developers. IACMS has no identity service of its own: it needs IAM v2 (`IACMS/iam-backend`) running._

## 1. Start IAM

In `iam-backend`, follow its README: Postgres, `.env`, `npm run db:setup`, `npm start` (port 3001). Create the first
platform admin with `npm run bootstrap:admin` and open the set-password link it prints. Open the console
(`iam-frontend`). Both the IAM console and the IACMS web client default to Vite's port 5173: run the IAM console
on 5175 (`npm run dev -- --port 5175`, then set `VITE_IAM_CONSOLE_URL=http://localhost:5175` for IACMS), or the
IACMS web client on 5174.

IAM settings for IACMS (IAM's `.env`):

```
IAM_ORG_SIGNUP=open          # one onboarding gate: the operator approves IACMS subscriptions
```

## 2. Register IACMS in IAM (console, once)

Signed in to the IAM console as the operator's owner:

1. **Organization**: create the operator organization (e.g. "IACMS Operator", slug `iacms`).
2. **API**: in that organization, create the IACMS API.
   - Identifier: `https://api.iacms.local` (any URL or `urn:`; it never changes).
   - Subscription policy: `approval`.
   - Note its id (uuid).
3. **Web client** (public, PKCE) for the IACMS web app:
   - Redirect URI: `<IACMS web origin>/auth/callback`, e.g. `http://localhost:5173/auth/callback`. Post-logout URI:
     `<IACMS web origin>/`.
   - Login policy: `member_select`. Grant types: `authorization_code`, `refresh_token`.
4. **Backend machine client** (confidential, `client_credentials`):
   - IAM API scopes: `iam:catalog:write iam:authz:read iam:roles:write iam:directory:read iam:members:write`
     (IAM grants them to every confidential machine client; the IACMS backend asks for what each call needs).
   - M2M access to the IACMS API, used for calls between IACMS services.
   - Give it a machine role holding the permissions services need for each other (`cases:read`, `file:upload`, …).
5. **Webhook** in the operator organization:
   - URL: `http://localhost:3000/api/v1/iam/webhooks`.
   - Events: `user.*`, `membership.*`, `role.*`, `role_assignment.*`, `api_subscription.*`.
   - Note its secret.
6. **Agencies**: each agency is an organization that subscribes to the IACMS API (the operator approves).
   - Create roles from the IACMS templates (Roles → from templates).
   - Give the agency's administrators `agency_admin`.

## 3. Configure IACMS

Every service reads the same settings (`infrastructure/.env` for compose, or each service's `.env`):

```
IAM_ISSUER=http://localhost:3001                 # exactly IAM's issuer
IACMS_API_IDENTIFIER=https://api.iacms.local
IACMS_API_ID=<api uuid>
IAM_CLIENT_ID=<backend machine client id>
IAM_CLIENT_SECRET=<its secret>
IAM_WEBHOOK_SECRET=<webhook secret>              # gateway only
```

The web client (`Client-main/.env`):

```
VITE_API_URL=http://localhost:3000
VITE_IAM_ISSUER=http://localhost:3001
VITE_IAM_CLIENT_ID=<web client id>
VITE_IACMS_API_IDENTIFIER=https://api.iacms.local
```

## 4. Publish the permission catalogue

```
node scripts/iam/sync-catalog.js --dry-run
node scripts/iam/sync-catalog.js
```

Run it again whenever `scripts/iam/catalog.js` changes (the deploy pipeline does this on every release).
