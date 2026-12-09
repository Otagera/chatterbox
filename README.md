# Chatterbox

Chatterbox is a Node.js application designed for robust, secure log management and background job processing. It provides a web interface for viewing and managing logs, users, and applications, alongside a comprehensive API for programmatic log ingestion and administrative tasks. Built with TypeScript, it utilizes MikroORM for database interactions (MongoDB), Express with Express-Promise-Router for handling HTTP requests, Pug with Tailwind CSS for the web UI, HTMX for a dynamic user experience, and BullMQ (with Redis) for managing background queues (including email sending).

## Key Features

-   **Secure Log Ingestion (API):** Applications can send logs via a secure API endpoint (`POST /api/logs`), authenticated with unique API Secrets.
-   **Advanced Log Viewing & Management (Web UI):**
    -   Near real-time log display with updates powered by HTMX.
    -   Efficient pagination for browsing large volumes of logs.
    -   Powerful log searching and filtering (by level, custom key, date range).
    -   Expandable log entries to view detailed, decrypted log data.
-   **User Management:**
    -   User login via email, initiating an OTP flow for application access.
    -   OTP (One-Time Password) based authentication for accessing specific application contexts within the UI and for retrieving API secrets programmatically.
    -   Email-based OTPs sent using Resend (via BullMQ email queue) and EJS templates.
    -   (Potential for Welcome emails via `welcomeEmail.service.ts`).
-   **Application Management (Web UI & API):**
    -   Users can create, view, and manage multiple logging applications.
    -   Secure generation and retrieval of API Secrets for each application, involving OTP verification.
    -   Ability to revoke or disable application access.
-   **Background Job Processing:**
    -   Utilizes **BullMQ** with **Redis** for robust background queue management (e.g., for sending OTP and other emails via `email` and `default` queues).
    -   Includes **Bull Board** dashboard accessible at `/worker/admin` for monitoring queues and jobs.
-   **Robust Security:**
    -   API authentication using per-application API Secrets.
    -   Encryption of sensitive log data at rest, tied to the specific application.
    -   Session-based authentication for the web interface (`express-session` with `connect-mongo` store).
    -   Hashing of sensitive tokens and OTPs.
    -   CSRF protection and other standard web security practices are recommended.
-   **Comprehensive API:** A dedicated API for programmatic interaction, covering log ingestion, user authentication, application lifecycle management, and API secret retrieval.
-   **Dynamic Web Interface:** The `ViewController` leverages **Pug** for server-side templating, **Tailwind CSS** for styling, and **HTMX** to provide a responsive and interactive user experience without requiring a full-fledged frontend framework.
-   **Environment Configuration**: Managed using `dotenv`.
-   **Asynchronous Route Handling**: Express routes leverage `express-promise-router` to simplify asynchronous operations, automatically catching errors and passing them to the error middleware.

## Prerequisites

-   Node.js (v16 or higher recommended)
-   npm or yarn
-   MongoDB instance (v4.4 or higher recommended)
-   Redis instance (essential for BullMQ)
-   PostCSS CLI (for Tailwind CSS, if modifying styles: `npm install -g postcss-cli`)
-   Resend account (for sending OTP and other emails).

## Installation

1.  **Clone the repository:**
    ```bash
    git clone [<chatterbox>](https://github.com/Otagera/chatterbox.git)
    cd chatterbox
    ```

2.  **Install dependencies:**
    ```bash
    npm install
    # or
    yarn install
    ```

3.  **Create a `.env` file** in the root directory and configure the following variables:
    ```dotenv
    # Application Port
    PORT=3005
    WORKER_PORT=3805 # Port for Bull Board or other worker-related services if separate

    # Database Configuration
    DB_NAME=chatterbox_db
    DB_URL=mongodb://localhost:27017 # Your MongoDB connection string

    # Redis Configuration (for BullMQ)
    REDIS_PORT=6379
    REDIS_HOSTNAME=localhost
    REDIS_USERNAME=default # Or your Redis username if ACLs are enabled
    REDIS_PASSWORD= # Your Redis password if set
    # Alternatively, provide a full Redis URL:
    # REDIS_URL=redis://your_user:your_password@your_host:your_port

    # Session Management
    SESSION_SECRET=your_very_strong_and_random_session_secret_here

    # Email Configuration (Resend)
    RESEND_API_KEY=your_resend_api_key
    RESEND_SENDER="Chatterbox <noreply@yourdomain.com>" # Verified sender address

    # Base URL (Optional, but can be useful for generating absolute links if needed)
    # BASE_URL=http://localhost:3005
    ```

4.  **Initialize the database schema** (if using MikroORM migrations or schema tool):
    ```bash
    npx mikro-orm schema:update --run
    # or refer to your project's specific MikroORM scripts in package.json
    # The provided `npm run init-db` (if available) might handle this or seed data.
    ```

5.  **Build Tailwind CSS** (if not automatically handled by dev script for initial setup):
    ```bash
    npm run tailwind:css
    ```

## Running the Application

1.  **Start the development server:**
    ```bash
    npm run start:dev
    ```
    This script typically compiles Tailwind CSS, watches TypeScript files, and restarts the server on changes. The application will usually run on `http://localhost:3005` (or the `PORT` specified in your `.env` file).

2.  **Build for production:**
    ```bash
    npm run build
    ```
    This script compiles TypeScript and builds the production Tailwind CSS.

3.  **Start in production mode:**
    ```bash
    npm run start
    ```
    This starts the application using the pre-built files from the `dist` directory. Ensure you have run `npm run build` first.

## Workflow / How to Use

### Web Interface (UI)

1.  **User Login:**
    -   Navigate to the application's web interface (e.g., `http://localhost:3005`).
    -   Use the login page (`/login`) to enter your email. This registers/identifies you and prepares for app-specific OTP access.
2.  **Application Management:**
    -   After providing your email, you'll be presented with a list of your applications or an option to create a new one.
    -   **Create New App:** If you create a new application, it will be registered under your email.
    -   **Select Existing App:** The first time you select an app, a code is sent to your email. After that the session (30 days from your last visit) covers all your apps: click the app name in the top bar to switch.
3.  **OTP Verification (UI):**
    -   Enter the OTP received via email into the provided form.
    -   Successful verification grants you access to the selected application's log dashboard.
4.  **Viewing Logs & API Key (UI):**
    -   Browse, search, and filter your application's logs.
    -   **New key** issues a fresh API secret for the app (the old one stops working).

### Programmatic API Secret Retrieval

1.  `POST /api/users/login` with `{ "email": "you@example.com" }`. A 6-digit code is emailed to you.
2.  `POST /api/users/otp` with `{ "email": "you@example.com", "otp": "123456" }`. The response holds a `loginToken` (valid for one hour) and your app names.
3.  With `Authorization: Bearer <loginToken>`:
    -   `POST /api/users/apps` with `{ "appName": "my-service" }` creates an app and returns its `apiSecret`.
    -   `POST /api/users/apps/my-service/secret` issues a new `apiSecret` for an existing app (the old one stops working).

A code allows five wrong guesses before it's discarded.

### Sending Logs (API)

-   Send `Authorization: Bearer <apiSecret>` and `appName: <your app>` headers to `POST /api/logs` or `POST /api/logs/bulk`. Use `https://`: a redirected POST loses its body.

### Error Tracking (Issues)

Every `error` or `fatal` log is grouped into an **issue**: one row per distinct bug, however many times it fires. The **Issues** page lists them with event counts, first/last seen, and the release each first appeared in. Resolve, ignore or reopen them there.

-   **Grouping** (`app/issues/fingerprint.ts`): a stack trace groups by error type plus the top three frames from your own code (function and file, not line numbers). With no stack, it uses the message with numbers, ids and quoted values replaced. With neither, it uses the log `key`.
-   **Send `error: { type, message, stack }`** with error logs to get stack-based grouping and a stack trace on the issue.
-   **Send `release`** (e.g. a git sha) on every log to see which deploy introduced or brought back a bug.
-   **Send `fingerprint`** (a string or array, e.g. `["payments", "timeout"]`) to override grouping.
-   **Emails**: a new issue, or a resolved one that comes back, emails the app's owner. Everything that turns up within a minute (`ISSUE_DIGEST_DELAY_MS`) goes into one email. Ignored issues never email. Set `PUBLIC_URL` to get a link to the Issues page in the email.
-   Issues outlive the 30-day raw logs, so counts and "first seen" stay accurate.
-   **Errors from before issue tracking** existed can be grouped once with `node dist/app/scripts/backfillIssues.js` (add an app name to limit it, or `--dry-run` to count). It sends no emails, leaves resolved issues resolved, and is safe to run again. Raw logs expire after 30 days, so that's as far back as it can go.

### Browser Errors

Your web pages can report their own errors. On the **Issues** page, open **Browser setup**:

1.  **Create a browser key** (`chbxpk_…`). Unlike the API secret it's safe in a web page: it can only send error events, and nothing can be read with it.
2.  **List the sites allowed to use it** (`https://myapp.com`, `http://localhost:5173`). Other sites' pages are refused, because browsers always send the page's real `Origin`.
3.  **Add the script** early in `<head>`:
    ```html
    <script src="https://chatterbox.otagera.xyz/sdk/browser.js"
      data-key="chbxpk_..." data-release="1.4.2"></script>
    ```

Uncaught errors and unhandled promise rejections are then sent automatically, and grouped into issues like server errors. In code:

```js
Chatterbox.captureError(err, { data: { orderId }, fingerprint: ["checkout"] });
Chatterbox.captureMessage("Payment form gave up", { level: "warn" });
Chatterbox.setRelease("1.4.3");
// Or start it yourself instead of using data-key:
Chatterbox.init({ key: "chbxpk_...", release: "1.4.2", beforeSend: (event) => event /* or null to drop */ });
```

-   Each page load sends at most 30 events, and at most 3 copies of the same error, so a crash loop doesn't flood you. The server also limits each visitor (60 per 15 minutes) and each key (5000 per 15 minutes).
-   The page URL's query string and hash go into encrypted `data`; only the path is stored in plain `context`.
-   Errors from scripts on other origins arrive as a bare "Script error." and are skipped. Serve your own scripts from your site, or with `crossorigin` and CORS headers, to get details.
-   Without source maps, minified stacks stay minified. Functions are renamed on every build, so grouping uses file names plus the normalized message instead of function names.

#### Source maps

Upload your build's source maps and browser stack traces show your original files, lines and function names, plus the line that threw. They are applied as each error arrives, before grouping, so issues group by your real code.

1.  Build with source maps but without the `//# sourceMappingURL` comment. In Vite that's `build: { sourcemap: "hidden" }`; in webpack, `devtool: "hidden-source-map"`.
2.  After each build, upload them for the release your pages send as `data-release`:
    ```sh
    curl -sO https://chatterbox.otagera.xyz/sdk/upload-sourcemaps.mjs
    CHATTERBOX_APP_NAME=my-site CHATTERBOX_API_SECRET=chbxsk_... \
      node upload-sourcemaps.mjs --url https://chatterbox.otagera.xyz --release "$(git rev-parse --short HEAD)" --delete dist
    ```
    Each `x.js.map` is uploaded as the map for `x.js`, named by its path inside `dist`. `--delete` removes the maps from `dist` once they're uploaded, so your original source isn't published with the site.

Things to know:
-   Maps are matched by release and file. An error from a release with no maps, or from before its maps were uploaded, stays minified, and becomes a different issue from the readable version of the same bug. Upload maps before deploying.
-   Maps are stored compressed and never served back. The 10 most recently uploaded releases per app are kept.
-   Function names come from the calling frame: the code at the call site names the function it called. The bottom frame of a stack has no caller, so it shows as `<anonymous>`.
-   The decoder is in `app/sourcemaps/sourcemap.ts`, written to be read. Indexed maps (with `sections`) aren't supported.

### Monitoring Background Jobs (Admin UI)
-   Navigate to `/worker/admin` to access the Bull Board dashboard and monitor background queues (e.g., email sending).

## API Documentation

The API allows for programmatic interaction with Chatterbox.

### Authentication

-   **Log endpoints** (`/api/logs`, `/api/logs/bulk`) and the `/api/apps/*` calls: `Authorization: Bearer <apiSecret>` plus an `appName` header.
-   **Account endpoints** (`/api/users/*`): an emailed code exchanged for a one-hour `loginToken`, sent as `Authorization: Bearer <loginToken>`. See *Programmatic API Secret Retrieval* above.
-   **Browser endpoint** (`/api/browser/:browserKey/events`): the public browser key in the URL, plus an `Origin` from the app's allowed sites. Write-only.
-   **Rate limits**: sign-in steps allow 20 requests per 15 minutes per IP; log endpoints allow 3000 per 15 minutes per app.

### Key API Endpoints

#### Log Ingestion

-   **`POST /api/logs`**: Submit a single log entry.
    -   **Authentication**: `Authorization: Bearer YOUR_APP_API_SECRET` and `appName: YourRegisteredAppName` headers.
    -   **Body Example**:
        ```json
        {
          "log": {
            "level": "info",
            "name": "UserLoginAttempt",
            "context": { "userId": "123", "ip": "192.168.1.100" },
            "time": "2025-05-10T20:00:00.000Z",
            "data": { "customField": "sensitive data here, will be encrypted" },
            "key": "AUTH_EVENT",
            "appName": "YourRegisteredAppName"
          }
        }
        ```
    -   **Success Response (`200 OK`)**: `{ "success": true, "message": "Logged succesfully" }`
-   **`POST /api/logs/bulk`**: Submit multiple log entries.
    -   **Body Example**: `{ "logs": [ /* array of log objects */ ] }`
-   **`GET /api/logs`**: Read your app's logs back, newest first, with `data` decrypted. Same headers as ingestion (`Authorization: Bearer chbxsk_...` and `appName`).
    -   **Query**: `since` (ISO date, epoch ms, or `15m` / `2h` / `7d`; default `1h`), `level`, `key` (exact), `traceId`, `fingerprint` (one issue's events), `limit` (1–200, default 50), `cursor` (the previous page's `nextCursor`).
    -   **Example**: `curl -H "Authorization: Bearer $SECRET" -H "appName: tools" "https://chatterbox.otagera.xyz/api/logs?since=15m&level=error"`
    -   **Success Response (`200 OK`)**: `{ "success": true, "count": 1, "logs": [ { "level": "error", "key": "...", "data": { ... }, "error": { "message": "...", "stack": "..." } } ], "nextCursor": null }`
    -   Each log also carries `release` and, for errors, `fingerprint` (the issue it was grouped into).
    -   Anyone holding the secret can read the logs as well as write them, so keep it server-side.
-   **`GET /api/issues`**: your app's issues, most recently seen first. Same headers as `GET /api/logs`.
    -   **Query**: `status` (`unresolved` (default), `resolved`, `ignored` or `all`), `limit` (1–100, default 25).
    -   **Success Response (`200 OK`)**: `{ "success": true, "count": 1, "issues": [ { "id": "...", "title": "TypeError: ...", "culprit": "loadUser (src/users.ts)", "level": "error", "status": "unresolved", "count": 42, "firstSeen": "...", "lastSeen": "...", "firstRelease": "...", "lastRelease": "...", "regressions": 0, "fingerprint": "..." } ] }`
    -   Pass an issue's `fingerprint` to `GET /api/logs` to read its events.
-   **`POST /api/sourcemaps?release=…&file=…`**: upload one bundle's source map (API secret). Body: the map, as `application/octet-stream`, up to 60 MB. `file` is the bundle's path as served, e.g. `assets/index-3f9a1c2b.js`. Re-uploading replaces it. `201` on success; `400` with the reason if the map can't be read.
-   **`GET /api/sourcemaps`**: releases with uploaded maps, newest first.
-   **`POST /api/browser/:browserKey/events`**: what the browser script sends to. Needs an allowed `Origin`; takes `text/plain` or JSON. Body: `{ "events": [ { "level": "error", "type": "TypeError", "message": "...", "stack": "...", "url": "...", "release": "...", "data": {}, "fingerprint": [] } ] }`, at most 20 events. Answers `204`.

#### User & Application Management

-   **`POST /api/users/login`**: `{ "email": "you@example.com" }` → emails a sign-in code. The reply is the same whether or not the account exists.
-   **`POST /api/users/otp`**: `{ "email": "you@example.com", "otp": "123456" }` → `{ "success": true, "loginToken": "chbxst_...", "expiresAt": "...", "apps": ["my-service"] }`.
-   **`GET /api/users/apps`** *(loginToken)*: `{ "success": true, "apps": [ { "appName": "my-service", "status": "active", "createdAt": "..." } ] }`.
-   **`POST /api/users/apps`** *(loginToken)*: `{ "appName": "my-service" }` → `201` with `apiSecret`. Names are unique across all users (409 if taken) and may contain letters, numbers, spaces and `_ . -`.
-   **`POST /api/users/apps/:appName/secret`** *(loginToken)*: issues a new `apiSecret`, re-enabling a revoked app. The old secret stops working at once.
-   **`POST /api/apps/verify`** *(apiSecret)*: `200` if the secret works, `401` with the reason if not. Sends no log.
-   **`POST /api/apps/authorize`** *(apiSecret)*: rotates the calling app's secret and returns the new one.
-   **`POST /api/apps/revoke`** *(apiSecret)*: disables the calling app's secret.

API secrets don't expire. Revoke or rotate them instead.

## Project Structure

-   **`app/`**: Core application logic.
    -   **`config/`**: Configuration files (e.g., `db.ts`, `config.ts`, `constants.ts`).
    -   **`controllers/`**: Handles HTTP requests and responses.
        -   `api.controller.ts`: JSON-based API endpoints.
        -   `view.controller.ts`: HTML-based web interface using Pug and HTMX.
        -   `services.ts`: Shared business logic for controllers.
    -   **`db/`**: MikroORM entity definitions (e.g., `AppKey.ts`, `Log.ts`, `User.ts`, `OTP.ts`). (Note: `db.ts` initializes ORM, entities are typically in `app/entities/`)
    -   **`entities/`**: MikroORM entity classes (e.g., `AppKey.ts`, `Log.ts`, `User.ts`, `OTP.ts`, `BaseEntity.ts`).
    -   **`middlewares/`**: Custom Express middleware (e.g., `auth.middleware.ts`).
    -   **`queue/`**: BullMQ queue services and worker handlers.
    -   **`services/`**: (If distinct from `app/controllers/services.ts`) Contains business logic.
        -   `email/` (example location): Contains email sending logic like `otpEmail.service.ts`, `sendEmail.handler.ts`.
    -   **`utils/`**: Utility functions (e.g., `security.util.ts`, `validate.util.ts`).
    -   **`interfaces/`**: TypeScript interface definitions.
    -   **`__tests__/`**: Unit and integration tests for application components.
-   **`sdk/`**: The Chatterbox SDK, a standalone module for log ingestion.
    -   **`index.js`**: Main SDK entry point.
    -   **`chatterboxTransport.mjs`**: Pino transport for the SDK.
    -   **`example.js`**: Example usage of the SDK.
    -   **`config.js`**: SDK configuration.
-   **`views/`**: Pug template files.
    -   **`assets/`**: Static assets (e.g., SVGs).
    -   **`email/`**: Pug templates for emails (e.g., `otp.ejs`, `welcome.ejs`).
    -   **`js/`**: Client-side JavaScript (if any beyond HTMX).
    -   **`styles/`**:
        -   `tailwind.css`: Input file for Tailwind CSS.
        -   `style.css`: Output CSS file generated by PostCSS.
-   **`index.ts`**: Main application entry point (typically at the root or `src/`).
-   **`mikro-orm.config.ts`**: Root configuration for MikroORM.
-   **`.env`**: Environment variable configuration.
-   **`package.json`**: Project dependencies and scripts.
-   **`postcss.config.js`** (likely): Configuration for PostCSS (for Tailwind CSS).
-   **`tailwind.config.js`** (likely): Configuration for Tailwind CSS.
-   **`tsconfig.json`**: TypeScript compiler options.

## Technology Stack

-   **Backend Framework:** Node.js, Express.js
-   **Language:** TypeScript
-   **Database ORM:** MikroORM (with MongoDB driver)
-   **Database:** MongoDB
-   **Web Interface Templating:** Pug
-   **CSS Framework:** Tailwind CSS (via PostCSS)
-   **Dynamic UI Enhancements:** HTMX
-   **Background Queues:** BullMQ
-   **Queue Datastore:** Redis
-   **Queue Monitoring:** Bull Board
-   **Email Sending:** Resend (`resend`) with EJS-rendered templates
-   **Authentication & Session:** `express-session` with `connect-mongo` store, Custom API Key/Secret logic, OTP generation & email verification.
-   **Data Validation:** Zod
-   **Security Utilities:** Hashing functions for tokens/OTPs, custom encryption for log data.
-   **Environment Management:** `dotenv`

## Scripts (from `package.json`)

-   `npm run start`: Starts the production server (requires prior build: `node dist/index.js`).
-   `npm run build`: Compiles TypeScript and builds Tailwind CSS for production (`npm run tailwind:css && tsc`).
-   `npm run start:dev`: Starts the development server with Tailwind CSS compilation, TypeScript watching, and auto-restart on changes (`npm run tailwind:css && tsc-watch --onSuccess "node dist/index.js"`).
-   `npm run start:prod`: Builds and starts the application (`tsc && node dist/index.js`). Similar to `npm run build && npm run start`.
-   `npm run tailwind:css`: Compiles Tailwind CSS using PostCSS (`postcss views/styles/tailwind.css -o views/styles/style.css`).
-   `npm test`: Runs all tests (jest).
-   `npm run test:watch`: Runs tests in watch mode (`NODE_ENV=test jest --watch`).
-   `npm run typecheckSDK`: Performs type checking for the SDK (`tsc sdk/chatterboxTransport.js --declaration --emitDeclarationOnly --allowJs`).

## License

This project is licensed under the MIT License.
