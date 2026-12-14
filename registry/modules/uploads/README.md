# File uploads (`uploads`)

Signed-in people upload, list, download and delete files. The bytes live on whichever file storage the project installed (`storage-local` or `storage-s3`); this module keeps the records, enforces the limits and the permissions, and gives the app a `/files` page.

```
morojs-stacks add uploads
```

It requires `db`, `identity` and `storage`, and uses `tenant` when tenancy is installed.

## Who owns a file

- **With tenancy installed**, a file belongs to the organization the request is for. Every member with `file:read` sees it; what else they may do follows their role there.
- **Without tenancy**, a file belongs to the signed-in user, and only that user sees it.

A person can never see, link or delete a file of another owner: asking for one answers `404`, exactly as for a file that does not exist. The owner is taken from the session, never from the request.

Quotas (`maxFilesPerOwner`, `maxTotalBytesPerOwner`) count per owner, so with tenancy they are per organization.

## Options

Set them under `modules.uploads` in `apps/api/src/stack.config.ts`. Every one has a default; the module works with none.

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    uploads: {
      maxFileBytes: 25 * 1024 * 1024,
      allowedTypes: ['image/*', 'application/pdf'],
      maxFilesPerOwner: 500,
      maxTotalBytesPerOwner: 2 * 1024 * 1024 * 1024,
      linkTtlSeconds: 120,
      sniffContentType: true,
    },
  },
});
```

| Option                  | Default                                        | Meaning                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxFileBytes`          | `10485760` (10 MB)                             | The largest file. See "Raising the size limit" below.                                                                                                                           |
| `allowedTypes`          | images, PDF, plain text, CSV, office documents | A list of MIME types (`application/pdf`) and `type/*` patterns (`image/*`). **`'*'` allows any type. `[]` allows nothing**, which turns uploading off. Entries are lower-cased. |
| `maxFilesPerOwner`      | `null` (unlimited)                             | The most files one owner may hold.                                                                                                                                              |
| `maxTotalBytesPerOwner` | `null` (unlimited)                             | The most bytes one owner may hold in total.                                                                                                                                     |
| `linkTtlSeconds`        | `300`                                          | How long a download link works, from 1 to 604800 (seven days, the most both storage providers allow).                                                                           |
| `sniffContentType`      | `true`                                         | Compare the first bytes of a file with its declared type and refuse a mismatch.                                                                                                 |

A wrong value stops the process at boot with a message naming the option (`module "uploads" option "linkTtlSeconds" ...`).

The default `allowedTypes` are `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `application/pdf`, `text/plain`, `text/csv`, Word, Excel and PowerPoint (old and new formats) and the OpenDocument text, spreadsheet and presentation types. SVG, HTML, scripts and archives are not on the list.

### Content sniffing

With `sniffContentType` on, the module checks the leading bytes for the types it can recognize without a library: PNG, JPEG, GIF, WebP, PDF, ZIP, gzip, the zip-based office formats (OOXML and OpenDocument) and the old OLE office formats. A declared type with a known signature must start with it; a text type (`text/*`, JSON, XML) must contain no NUL byte and no binary signature. Types it cannot recognize (`application/octet-stream`, a custom type) pass. The refusal is `415 content_mismatch` and nothing is stored. This is a check against mistakes and disguises, not a virus scan.

### Raising the size limit

MoroJS reads the whole request body before the module sees it and refuses a body larger than the server's own `bodySizeLimit` (10 MB by default) with `413` before any route runs. A project that raises `maxFileBytes` above 10 MB must raise that limit too, in the same file:

```ts
export const config = defineStackConfig<ModuleOptions>({
  modules: { uploads: { maxFileBytes: 50 * 1024 * 1024 } },
});
```

and pass `moro: { server: { bodySizeLimit: '50mb' } }` to `createStack` in `api.ts`. `maxFileBytes` can be lower than the server limit (the module then answers `413 file_too_large` itself); it cannot take effect above it. The body limit applies to the whole api, so keep it as small as the largest file you really accept. Memory use per request is about one body, and a file is held whole in memory while it is checked and stored.

## Routes

All under `/api/uploads`, all require sign-in.

| Route                    | Permission    | Does                                                                                                         |
| ------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------ |
| `PUT /files?name=&type=` | `file:write`  | Upload: the request body is the file's raw bytes. Returns the file's details.                                |
| `GET /files`             | `file:read`   | List, newest first. `?limit=` (1 to 100, default 25) and `?cursor=` (the `nextCursor` of the previous page). |
| `GET /files/:id`         | `file:read`   | One file's details.                                                                                          |
| `POST /files/:id/link`   | `file:read`   | A time-limited download link (`{ url, expiresAt }`), made by `storage.signedUrl`.                            |
| `DELETE /files/:id`      | `file:delete` | Delete the file and its stored object.                                                                       |
| `GET /limits`            | `file:read`   | The configured limits and what the owner has used so far (what the page shows).                              |

### How a file is uploaded

The module takes a raw-body `PUT` rather than a multipart form. MoroJS parses a multipart body into memory under `maxUploadSize` (100 MB by default) before any route runs, so a form upload could not be held to `maxFileBytes` earlier than a raw body is held to `bodySizeLimit`; and the raw bytes arrive exactly as sent (`req.rawBody`), whatever Content-Type the request used.

- `name`: the file's name, URL-encoded. It is only shown to people; it never decides where bytes are stored.
- `type`: the file's MIME type. When absent the request's `Content-Type` is used, and `application/octet-stream` when that is absent too.
- Send the body as `application/octet-stream` so no body parser interprets it (an invalid JSON file sent as `application/json` would be refused by the framework before this module runs).

```ts
// In the browser (the /files page does this, with progress, through an XMLHttpRequest)
const query = new URLSearchParams({ name: file.name, type: file.type });
const response = await fetch(`/api/uploads/files?${query}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/octet-stream' },
  body: file,
});
const { data } = await response.json(); // { id, name, contentType, size, checksum, ... }
```

Errors use the usual envelope. The ones specific to this module:

| Status | `code`             | When                                                               |
| ------ | ------------------ | ------------------------------------------------------------------ |
| 400    | `empty_file`       | the body is empty                                                  |
| 400    | `invalid_type`     | `type` is not a MIME type                                          |
| 413    | `file_too_large`   | over `maxFileBytes` (a body over the server limit is a bare `413`) |
| 415    | `type_not_allowed` | the type is not in `allowedTypes`                                  |
| 415    | `content_mismatch` | the contents do not look like the declared type                    |
| 409    | `quota_files`      | the owner already holds `maxFilesPerOwner` files                   |
| 409    | `quota_bytes`      | the file would take the owner over `maxTotalBytesPerOwner`         |

All checks run before anything is stored. The limit checks, the type check and the sniff run on the bytes already in memory, in that order of cost, and a refused upload leaves no row and no object.

### Using it from your own pages

A module cannot import another module's web package, so the upload control on `/files` is not reusable from other modules. A project builds on the contract instead, from its own pages or from another module that lists `uploads` in `optional`:

```ts
import { createClient } from '@morojs/client/http';
import { contract as uploads, UPLOAD_PATH } from '@modules/uploads-contract';

const api = createClient({ uploads }, { baseUrl: '/api' }).uploads;
const limits = await api.limits(); // maxFileBytes, allowedTypes, used, ...
const page = await api.list({ query: { limit: 10 } });
const { url } = await api.link({ params: { id } });
```

To upload from your own page, send the bytes to `UPLOAD_PATH` with `fetch` or an `XMLHttpRequest` as in the example above (the typed client sends JSON, so it cannot carry the bytes). A project that wants the same dropzone and progress bar copies `web/components/upload-control.tsx` into its own app, which owns that copy.

Other server code reacts to files by subscribing to the events below; it does not read this module's tables.

## Downloads

`POST /files/:id/link` returns a link made by the storage provider, valid for `linkTtlSeconds`. Whoever holds the link can download the file until it expires, with no session, so keep the lifetime short. With `storage-local` the link points at `/api/storage-local/download` and is signed with `STORAGE_LOCAL_SECRET`; with `storage-s3` it is a presigned S3 link.

Files are never served by this module. The storage providers decide how a download is presented: `storage-local` sends `X-Content-Type-Options: nosniff` and a `Content-Security-Policy: sandbox`, and `Content-Disposition: attachment` with the file's name for every link this module issues (it passes `downloadName`), so an uploaded file is saved rather than opened and cannot run script from the api's origin; `storage-s3` signs the same `Content-Disposition` into the link. The default `allowedTypes` contain no type that can, and a project that adds one (`text/html`, `image/svg+xml`) is responsible for it.

The stored object's key is generated (`uploads/<id>` plus an extension from the declared type, for example `uploads/3f2c.pdf`), never taken from the file name. The original name is kept for display, sanitized: only the last path segment is kept, control and invisible characters (including right-to-left overrides) are removed, `/ \ : * ? " < > |` become `_`, leading and trailing dots go, the name is cut to 200 characters keeping a short extension, and an empty result is `file`. The download link is issued with the stored name (`downloadName`), so the file is saved under it on both providers: `storage-local` answers with a `Content-Disposition` header and `storage-s3` signs `response-content-disposition` into the URL, which works across origins where the `download` attribute does not.

## What happens when something fails

A file's row is the record of where its bytes are, so the order of operations is chosen to leave nothing unreachable:

- **Upload**: the row is inserted as `pending` and counted against the owner's quota in one transaction (the quota check and the insert are one decision under a lock, so concurrent uploads cannot both take the last slot); then the bytes are stored; then the row becomes `ready` and `uploads.file.created` is queued in that same transaction. If storing fails, the row and the quota are released and the caller gets a generic `500`. If the process dies in between, a `pending` row older than an hour is removed by the sweep job.
- **Delete**: the row is marked `deleting` (hidden from every list, link and detail at once and still counted), the stored object is removed, then the row is deleted, the quota is released and `uploads.file.deleted` is queued in one transaction. If the storage delete fails, the row stays `deleting`, the call answers a generic `500`, and the same call can be repeated. A `deleting` row nobody retried within five minutes is finished by the sweep job (which then queues the event).
- The `uploads.sweep` job runs every ten minutes in the `worker` process, on any number of workers.

`storage-local` and `storage-s3` 1.1.0 implement `storage.delete(key)`, so a delete removes the bytes as well as the record. A storage provider written for kit 1.0 has no `delete`: the module then removes the record and the quota but cannot remove the bytes, logs a warning naming the key, and the object stays in storage under an unguessable key that no link is issued for.

## Events

Both are queued in the transaction that changes the data and delivered through the queue to subscribers in the worker (`ctx.on`). The payloads are in the contract's `events`.

- `uploads.file.created`: `fileId`, `ownerKind` (`org` or `user`), `ownerId`, `uploadedBy`, `name`, `contentType`, `size`.
- `uploads.file.deleted`: `fileId`, `ownerKind`, `ownerId`, `uploadedBy`, `name`, `size`.

## Permissions

| Permission    | Needed for                                                 |
| ------------- | ---------------------------------------------------------- |
| `file:read`   | list, details, download links, `limits`, the `/files` page |
| `file:write`  | upload                                                     |
| `file:delete` | delete                                                     |

Suggested grants (`defaultRoles`, collected into `roles.gen.ts` by `gen`; your `roles.ts` has the last word):

| Role                | Holds                                    |
| ------------------- | ---------------------------------------- |
| `self` (no tenancy) | `file:read`, `file:write`, `file:delete` |
| `admin`             | `file:read`, `file:write`, `file:delete` |
| `member`            | `file:read`, `file:write`                |
| `owner`             | everything, through tenancy's `*`        |

With tenancy, members can upload and see the organization's files but not delete them; give `member` `file:delete` in `roles.ts` to change that.

## Page

`/files` in the signed-in app, with a **Files** item in the navigation (shown to callers holding `file:read`): the limits in plain words, an upload button and a drop area with a progress bar per file and a clear message for each refusal (too large, wrong type, quota, mismatch), the list (name, type, size, date, newest first, "Show older files" for more), download, and delete behind a confirmation. Every text is a message key `uploads.*`, so a project rewords or translates it in `apps/web/messages/<locale>.json`. The page is built from `@stack/ui` components.

## Database

Two tables, on PostgreSQL, MySQL and SQLite: `uploads_files` (one row per file: owner, storage key, sanitized name, type, size, SHA-256 checksum, status, times) and `uploads_usage` (one row per owner with the running count and byte total, which is also the lock for the quota check). The module does not use `tenantScoped`, whose `orgId` column is required, because without tenancy there is no organization: a row names its owner as `subjectKind` (`org` or `user`) plus `subjectId`, the same shape `billing` uses, and every query filters by it.

## Several replicas

Nothing is kept in the process. The quota lock and every state change are in the database, and the sweep is safe on any number of workers (a row is removed by exactly one of them). Whether uploads are correct across replicas then depends on the storage provider: `storage-s3` is shared and correct; `storage-local` keeps files on one machine's disk, so it is for one replica only (`doctor --replicas` reports it).
