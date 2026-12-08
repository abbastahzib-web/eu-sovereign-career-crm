<img src="assets/header.svg" alt="EU Sovereign Career CRM" width="100%">

A small pipeline CRM for running a job search or a business development pipeline, built to keep its data in Europe. It runs on one EU hosted server, stores everything in a single file on that server, and does not depend on any US cloud service for storage, sign in or hosting.

![Board view with fictional sample data](docs/screenshot.png)

All names and companies in the screenshot and in `sample-data/` are made up.

## Why I built it

Most CRM tools put your contacts, notes and correspondence on US hyperscale clouds by default. For a pipeline that holds personal data about real people (recruiters, founders, investors), I wanted a version where I can say exactly where every byte lives. This project is a working answer to that question, kept deliberately small so the whole thing can be read and checked in an afternoon.

## What it does

1. Board and list views of opportunities across stages: qualified, applied, first call, interviewing, negotiating, offer, plus on hold and closed.
2. Per opportunity: contacts, an activity log (email, call, meeting, note and more), files, recent news, fit and risk notes, and the next step with a date.
3. Quick filters and counters: hot leads, items due within 7 days, items that have gone quiet.
4. A "not a fit" list, so a company you rejected stays out of future research.
5. Tailored CV and cover letter drafts, built only from a "master facts" profile you write yourself, exported as Word files by a small built in .docx writer.
6. Export of all data as one JSON file at any time, and import from such a file.
7. Works as a home screen web app on a phone.

## Where the data lives

| Part | Where it runs | Notes |
|---|---|---|
| Web server and page | alwaysdata, a French host with data centres in Paris | Free plan is enough. Any EU server that runs Node.js works the same way. |
| Database | One JSON file on the same server | Written atomically, with a daily backup kept for 30 days. |
| Uploaded files | A folder on the same server | Never sent elsewhere. |
| Fonts and icons | Served from the same server | No Google Fonts or other CDN calls. |
| Sign in | Password checked on the server | PBKDF2 hash, HttpOnly and Secure cookie, lockout after ten wrong attempts. |
| AI drafting | Optional, off by default | See below. |

The server is plain Node.js with no third party packages, so there is no supply chain to audit beyond Node itself.

## What "sovereign" means here, and what it does not

I want to be precise about this, because the word is easy to overclaim.

1. Storage, hosting and sign in are fully in the EU, with an EU provider under EU law. Nothing in the core app calls a US service.
2. AI drafting is optional and pluggable. The server can call Mistral (a French provider) if you set a key. Without a key, the Draft buttons put a request in a queue, and any external job holding the API token can pick it up and write the draft back. Whoever does the drafting sees the prompt, which includes your master facts and the role details, so choose that provider with the same care as the host.
3. Automated research and inbox sync are not part of this repository. They are separate scheduled jobs that write through the token API. Where those jobs run, and which services they use, decides how sovereign that part is.
4. Your browser, your email provider and your phone are outside the scope of this project.

In short: the system of record is EU sovereign. The optional helpers around it are as sovereign as the providers you plug in.

## Run it locally

You need Node.js 20 or newer.

1. Create your settings: run `node tools/hash-password.js`, or open `tools/make-settings.html` in a browser (it works offline). Both give you three lines: `CRM_PASSWORD_HASH`, `CRM_SECRET` and `CRM_API_TOKEN`.
2. Start the server with those three values as environment variables, then run `npm start`.
3. Open `http://127.0.0.1:8100`, sign in, and press Manual Refresh at the bottom of the page. Choose `sample-data/demo.json` to load the fictional example pipeline.

Your data is written to `data/`, which is ignored by git.

## Deploy on alwaysdata

1. Create a free account at alwaysdata.com and accept their data processing terms.
2. Upload `server.js`, `package.json`, `public` and `tools` into a folder named `crm` (WebDAV or SFTP).
3. Under Web, Sites, create a Node.js site with command `node server.js`, working directory `crm`, and the three settings from above as environment variables. Force HTTPS.
4. Optional: add `MISTRAL_API_KEY` to turn on direct drafting.

## API for scheduled jobs

External jobs authenticate with `Authorization: Bearer CRM_API_TOKEN`. Paths follow a simple document layout: `opps/{id}`, `opps/{id}/activity/{id}`, `opps/{id}/news/{id}`, `opps/{id}/drafts/{kind}`, `notfit/{id}`, `queue/{id}`, `meta/profile`, `meta/sync`.

1. Read a collection: `GET /api/col?path=opps`
2. Read a document: `GET /api/doc?path=meta/sync`
3. Write: `POST /api/doc` with `{"path":"opps/acme","op":"set","data":{...}}`. The op can be `set`, `merge`, `update` or `delete`. Add `"ifVersion": n` to refuse a write when the document changed in the meantime.
4. Add with a generated id: `POST /api/add` with `{"path":"opps/acme/activity","data":{...}}`

## Project layout

1. `server.js`: the whole server, about 330 lines.
2. `public/`: the single page app, sign in page, fonts, icon and a small client API.
3. `tools/`: password and settings helpers.
4. `sample-data/demo.json`: a fictional pipeline to try it with.
