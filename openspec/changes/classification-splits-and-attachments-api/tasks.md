## 1. Shared pieces

- [ ] 1.1 Write the spec, then refuse an unknown, revoked or missing key before reading a body. Raise the body limit on the two upload paths only, with a spec for a body over each limit.
- [ ] 1.2 Write the spec, then `domain/category-icon.ts` with Sure's keywords in Sure's order.

## 2. Categories, merchants and tags

- [ ] 2.1 Write the route spec, then `GET /categories` with `roots_only`, `parent_id` and pages, `GET /categories/:id` and `POST /categories`.
- [ ] 2.2 Write the route spec, then `GET /merchants`, `GET /merchants/:id` and the 404 of `/merchants/:id/logo`.
- [ ] 2.3 Write the spec, then `POST /merchants` from a CSV file: header variants, skipped rows, refused files.
- [ ] 2.4 Write the route spec, then the five operations of `/tags`, in `PATCH` and `PUT`.

## 3. Splits

- [ ] 3.1 Write the ledger specs, then extend `SplitLine` with a merchant, tags, notes and an exclusion; the existing split specs pass unchanged.
- [ ] 3.2 Write the route spec, then `GET`, `POST`, `PATCH`, `PUT` and `DELETE /transactions/:id/split`, from a parent and from a line, with read-only and annotating access.

## 4. Attachments

- [ ] 4.1 Write the ledger spec, then add several files in one transaction, identical ones once, with the limit of ten.
- [ ] 4.2 Write the route spec, then `POST /transactions/:id/attachments` and `DELETE /transactions/:id/attachments/:attachmentId`.

## 5. Documentation and delivery

- [ ] 5.1 Extend the end-to-end test of the API: a script creates a tag, splits a transaction and attaches a receipt, and the interface shows the three.
- [ ] 5.2 Extend `docs/api/openapi.json`, `docs/deployment.md`, `docs/sure-parity.md`, AD-27 and, for uploads, `docs/security-model.md`.
- [ ] 5.3 Run the verification gate of `AGENTS.md`, the self-review, then sync the specs and archive this change in its pull request.
