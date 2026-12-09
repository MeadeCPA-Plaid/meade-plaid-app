# 2. Client handling

## Client fields and screens

Staff manage clients from the Clients list (search box, status filter) and a client detail screen that holds banks, transactions, liabilities, investments and documents. All of it is behind staff login.

| Field | Required | Notes |
| --- | --- | --- |
| First name, last name | Yes | Trimmed |
| Email | Yes | Lower-cased and trimmed; must look like an email; unique among active clients |
| Account type | Yes |  |
| Fiscal year start date | Yes |  |
| State | Yes |  |
| Business name, phone number | No |  |
| Tax-rate fields (federal, state, self-employment, blended, target savings %) and income type | No | Stored for staff use; not sent to the browser list or detail views |

The list can be searched by name, email or business name (case-insensitive) and filtered by sync status. Each row shows a bank-status summary: a client needs attention when any of its banks is `login_required`, `needs_update` or `error`.

## Creating

`POST /api/clients` from the Create Client dialog.

1. Missing required fields → 400 listing which ones.
2. Email must match a basic email pattern → otherwise 400 "Invalid email format".
3. If an active client already has that email → 409 "A client with this email already exists".
4. The client gets a new internal UUID (`client_uuid`) used for document folders and Plaid.
5. Success returns 201 with the new id and the message "Client created successfully".

The Plaid user id is not created here; it is created the first time a link is sent.

## Editing

`PUT /api/clients/{id}` from the Edit Client dialog. Only a fixed list of fields can change (names, business name, email, phone, account type, fiscal year start, state, the tax-rate fields, income type and sync status); anything else sent is ignored. Changing the email re-checks that no other active client has it (409 "Another client with this email already exists"). An empty update or unknown client returns 400 / 404. Success returns "Client updated successfully".

## Archiving and deleting

"Delete client" is a soft delete — nothing is erased from the database.

1. Each active bank of the client is archived first: Plaid is told to disconnect it, then the connection, accounts, transactions, holdings, investment transactions and liabilities are flagged archived with reason `client_archived`.
2. The client is archived **last** (`is_archived = true`), so a failure part-way can be retried.
3. If Plaid can't be reached for a bank, the data is still archived; staff see a warning that the bank may still be connected at Plaid.
4. Archived clients disappear from lists and searches, and their documents can no longer be downloaded.

Success returns "Client and all related data deleted successfully" (the wording is kept from the earlier version). To see what each table does on archive, read [Database](03-database.md#archiving-and-deletion).

## Re-using an email after delete

The app's duplicate-email check only looks at active clients, but the database index `uq_clients_email` covers **all** clients, archived ones included. So creating a new client with a deleted client's email passes the app check and then fails at the database (a generic error). Treat a deleted client's email as unavailable until this is fixed, for example by making the index apply to active clients only. To confirm on sandbox.

## Limits and gaps

- No way in the app to un-archive a client; it takes a database change.
- Email validation is a basic pattern check only.
- Staff cannot yet view archived clients or their data in the app; the CSV export covers active clients.
- There is no per-staff permission model: any signed-in staff member can create, edit and delete clients.

## How to test

1. Create a client with all required fields; confirm it appears in the list.
2. Try the same email again and confirm the 409 message.
3. Edit the client's name and phone; reload and confirm.
4. Connect a sandbox bank, then delete the client; confirm the client and bank vanish from the app.
5. Create a new client with the deleted client's email and see whether it works (see above).
