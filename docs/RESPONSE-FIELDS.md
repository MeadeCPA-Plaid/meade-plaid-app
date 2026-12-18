# API response inventory

The first data column describes sandbox before this patch. The last column traces reads in `frontend/src`. A service declaration alone does not establish a screen dependency. Paths below start at `/api`.

| Method and path | Previous successful response | Consumer and fields used |
| --- | --- | --- |
| GET clients | Client contact and filing data, sync status and dates, item counts, count and filters | ClientList and SendLinkDialog use clients with client_id, first_name, last_name, business_name, email, phone_number (shown in the link dialog), account_type, item_count and items_needing_attention. The list also checks four optional status flags that this query never supplied. |
| GET clients/:id | Client identity, contact and filing data, five tax rates/targets, income type, sync information and timestamps | ClientDetail, EditClientDialog and export use client_id, client_uuid, first_name, last_name, business_name, email, phone_number, account_type, fiscal_year_start_date and state. |
| POST / PUT clients | Creation returns client_id, client_uuid and message. Update returns client_id and message. | CreateClientDialog uses client_id. EditClientDialog checks success only. |
| DELETE clients/:id | message, client_id, client_name, deleted counts, plaid_removal counts, warning | ClientDetail displays warning if present. |
| GET clients/:id/items | items with item and institution identifiers, status, errors, dates, archive flag and account rows | ClientDetail uses item_id, institution_name, displayed prefix of plaid_item_id, status, last_error_code, last_error_message, consent_expiration_time, has_sync_updates, transactions_last_successful_update, created_at and accounts. On sandbox it filtered on is_archived and is_active in the browser. The endpoint now applies those same checks. Account cards use account_id, account_name, official_name, account_type, account_subtype, current_balance and available_balance. |
| GET items/:id | Item row including cursor and nested account rows | getItem is declared in services/api.ts. No screen calls it. |
| DELETE items/:id | item_id, plaid_item_id, institution_name, plaid_removal, warning and deleted counts | ClientDetail reads warning. |
| POST plaid/link-token | hostedLinkUrl, linkToken, expiresAt, clientName, isUpdateMode, multiItemEnabled, accountSelectionEnabled, plus plaidUserId on creation | SendLinkDialog copies or opens hostedLinkUrl and displays expiresAt. |
| GET link-sessions | linkTokens with link and client identifiers, contact and session details, recommendation, summary and filters | ClientDetail shows last_session_status and created_at. |
| GET transactions | Selected transaction row with account, item, institution and client fields, pagination | ClientDetail and CategorySelector use transaction_id, transaction_date, merchant_name, original_description, merchant_logo_url, amount, pending, payment_channel, is_transfer, plaid_primary_category, plaid_detailed_category, plaid_confidence_score, category_verified, manually_verified, manual_primary_category, manual_detailed_category and pagination.total. |
| GET transactions/:id | All transaction columns plus account and institution context | getTransaction in services/transactions-api.ts has no screen caller. |
| Transaction category and verification writes | success, transaction_id, primary_category, detailed_category, manually_verified | ClientDetail refreshes after the request succeeds. |
| POST transactions/sync/:itemId | success, item_id, plaid_item_id, transactions counts, is_initial_sync, error | ClientDetail reads success, transactions.added, modified and removed, and error on failure. |
| POST transactions/sync and refresh | Bulk status, totals and per-item results, or refresh success, item_id and message | No bulk screen caller. ClientDetail checks refresh request status. |
| GET investments | holdings and transactions with security and account data, summary totals | InvestmentCards uses holding_id, quantity, institution_price, institution_price_as_of, institution_value, cost_basis, vested_quantity, vested_value and security (ticker_symbol, name, type, is_cash_equivalent, sector, industry, close_price, close_price_as_of, option_contract). Options display underlying_ticker, contract_type, strike_price and expiration_date. Transactions use investment_transaction_id, transaction_date, name, transaction_type, transaction_subtype, amount, price, quantity, fees and security ticker_symbol, name and type. The account-filtering helpers in investments-api use account_id on both arrays. |
| POST investments/sync | success, item_id and counts for holdings, securities and transactions | No screen caller. |
| GET liabilities | Credit, student and mortgage rows including internal IDs. Credit includes APR rows. | ClientDetail matches account_id. LiabilityCards renders loan terms, balances, payments, interest, account details and mortgage address. APRs use apr_percentage, apr_type, balance_subject_to_apr and interest_charge_amount. |
| POST upload-url | docId, blobPath, uploadUrl, sasUrl, expiresAt, taxYear and maxBytes | documents-api uses docId, blobPath, uploadUrl and taxYear for upload and confirmation. The URL itself contains the relative storage path. |
| PUT document-upload | Empty | documents-api checks status. |
| POST documents | docId, message and optional sameFileInOtherYear, or duplicate, existingDoc and message | documents-api reads duplicate and existingDoc.doc_id, filename and uploaded_at. DocumentDropzone uses cross-year information. |
| GET documents | documents containing doc_id, client_uuid, tax_year, blob_path, filename, file_size, sha256_hash, uploaded_by, uploaded_at and also_in_years | ClientDetail uses doc_id, filename, tax_year, uploaded_at and also_in_years. |
| GET documents/:docId | Single document row without also_in_years | No screen caller. |
| GET documents/:docId/download and DELETE documents/:docId | File attachment or empty archive response | ClientDetail downloads the file and checks archive status. |
| GET export-client-data | ZIP with CSV files from explicit per-file column lists | export-api downloads the archive as a file. All exported columns are deliverable content. |
| POST plaid/webhook | status, message, webhook_id and sometimes log_id | Plaid consumes the HTTP acknowledgment. No browser caller. |
| GET ping | ok, node and time | Health check. No frontend consumer. |
| sandbox/test | Test outcome, diagnostic data and nested results specific to the operation | No screen caller. The Node server excludes this test route. |

Upload and download errors, validation failures, and the shared reference-number error response are separate contracts from successful data responses.

## Fields removed from successful responses

| Endpoint | Removed fields |
| --- | --- |
| GET clients | count, filters (search, status, hasIssues). Each client loses client_uuid, fiscal_year_start_date, state, sync_status, last_synced, created_at. |
| GET clients/:id | federal_effective_tax_rate, state_effective_tax_rate, self_employment_tax_rate, blended_effective_tax_rate, target_tax_savings_percent, income_type, sync_status, last_synced, created_at, updated_at. |
| POST clients | client_uuid. |
| PUT clients/:id | client_id. |
| DELETE clients/:id | client_id, client_name, deleted (transactions, accounts, items, link_tokens, webhook_logs), plaid_removal (requested, removed, failed). |
| GET clients/:id/items | Item fields client_id, institution_id, updated_at, is_archived. Account fields item_id, plaid_account_id, credit_limit, is_active, last_updated_datetime. The bank card uses only the first 12 characters of plaid_item_id and now receives that prefix. |
| GET items/:id | item_id, client_id, plaid_item_id, institution_id, institution_name, is_oauth, status, last_error_code, last_error_message, consent_expiration_time, has_sync_updates, transactions_cursor, transactions_last_successful_update, created_at, updated_at, accounts (account_id, item_id, plaid_account_id, account_name, official_name, account_type, account_subtype, current_balance, available_balance, credit_limit, is_active, last_updated_datetime). |
| DELETE items/:id | item_id, plaid_item_id, institution_name, plaid_removal, deleted (transactions, accounts, webhook_logs, removed_from_plaid). |
| POST plaid/link-token | linkToken, clientName, isUpdateMode, multiItemEnabled, accountSelectionEnabled, plaidUserId (creation only). |
| GET link-sessions | link_token, client_id, client_name, client_email, hosted_link_url, status, last_session_error_code, last_session_error_message, attempt_count, expires_at, used_at, action_needed, recommendation (action, message, canResend), summary (total, needsResend, expired, waiting, completed), filters (clientId, status, needsAction, days). |
| GET transactions | account_id, plaid_transaction_id, transaction_datetime, posted_date, authorized_date, merchant_website, iso_currency_code, transaction_status, created_at, updated_at, account_name, account_type, account_subtype, item_id, institution_name, client_id. Pagination loses limit, offset, hasMore. |
| GET transactions/:id | transaction_id, account_id, plaid_transaction_id, transaction_date, transaction_datetime, posted_date, authorized_date, merchant_name, original_description, merchant_logo_url, merchant_website, amount, iso_currency_code, payment_channel, transaction_code, pending, is_transfer, transaction_status, is_removed, plaid_primary_category, plaid_detailed_category, plaid_confidence_score, category_verified, final_category, processed_into_ledger, updated_since_process, sync_status, created_at, updated_at, is_archived, archived_at, archive_reason, manually_verified, manual_primary_category, manual_detailed_category, account_name, account_type, account_subtype, item_id, institution_name, client_id. This endpoint previously selected every transaction column. |
| PUT transactions/:id/categorize and /verify | success, transaction_id, primary_category, detailed_category, manually_verified. |
| POST transactions/sync/:itemId | item_id, plaid_item_id, is_initial_sync and unused error on success. |
| POST transactions/sync | success, message, synced, failed, totals (added, modified, removed), results (item_id, plaid_item_id, success, added, modified, removed, error) on successful and empty batches. |
| POST transactions/refresh/:itemId | success, item_id, message. |
| GET investments | Holdings lose institution_price_datetime, iso_currency_code, unofficial_currency_code, account_name, account_balance. Holding securities lose security_id, plaid_security_id, subtype, fixed_income and unlisted option_contract properties. Investment transactions lose plaid_investment_transaction_id, cancel_transaction_id, iso_currency_code, unofficial_currency_code, account_name and security.security_id. Summary loses total_holdings, total_transactions and total_value. |
| POST investments/sync/:itemId | success, item_id, holdings, securities, transactions. |
| GET liabilities | Credit loses credit_liability_id and aprs[].apr_id. Student loses student_liability_id, loan_status_end_date, repayment_plan_description, last_statement_balance, last_payment_amount, last_payment_date. Mortgage loses mortgage_liability_id. |
| POST upload-url | sasUrl (legacy alias), expiresAt and maxBytes. The currently shipped documents-api reads uploadUrl. Staff who already have the page open may need to reload it before starting an upload. |
| POST documents | docId and sameFileInOtherYear.uploadedAt on a new save. The same-year duplicate response retains its original fields. |
| GET documents | client_uuid, blob_path, file_size, sha256_hash, uploaded_by. |
| GET documents/:docId | doc_id, client_uuid, tax_year, blob_path, filename, file_size, sha256_hash, uploaded_by, uploaded_at. |
| POST plaid/webhook | status, message, webhook_id, log_id from successful acknowledgments. |
| GET ping | node, time. The existing health indicator is ok. |
| POST sandbox/test (excluded from VM routing) | success, test, message, duration_ms and data on success. Diagnostic data across modes includes item_id, plaid_item_id, was_duplicate, institution_id, institution_name, account_count, client_id, new_status, webhook_code, status, expected_status, has_sync_updates, note, next_action, final_status, hosted_link_url, link_token, expires_at, steps (step, status, institution, new_status, link_token, hosted_link_url, expires_at), and results containing nested test outcomes. Failed tests also omit diagnostic data. |
| GET export-client-data | In transactions.csv, Pending is followed by Category, Detailed Category, Verified and Manually Verified. The sandbox queries include archived connections and inactive accounts when exporting an active client. Each child CSV applies its existing row filters. |
| PUT document-upload, GET documents/:docId/download, DELETE documents/:docId | No JSON fields to remove. |

The Send Link dialog displays the selected client's phone number. The liability cards display the student and mortgage account numbers and the mortgage address. Those fields are part of the corresponding screen contracts. The hosted link and its expiration are required to copy and open a bank invitation. Staff need the Plaid disconnect warning on both archive actions.


## Messages and uploads

Client creation, update and archive, bank connection archive, and document confirmation all return their original success message. A same-year duplicate returns the original duplicate message. Archive responses can also include a Plaid disconnect warning.

The browser obtains the signed URL, uploads the file, then confirms it with POST /documents. Confirmation requires blobPath and rebuilds the relative path from clientUuid, taxYear, docId and filename. A missing or mismatched path returns HTTP 400. File checks and the database insert use the rebuilt path.

## Query conditions removed during review

| Endpoint | Conditions removed from the first patch to restore sandbox behavior |
| --- | --- |
| GET clients | Removed `status IS DISTINCT FROM 'archived'` from the item counts. |
| GET clients/:id/items | Removed `is_archived = false` from the client existence check and `status IS DISTINCT FROM 'archived'` from the item query. Items still use their existing `is_archived = false` predicate. Accounts use `is_active = true`, the same check previously made by the screen. |
| GET items/:id | Removed `status IS DISTINCT FROM 'archived'` from the item lookup. |
| GET transactions and GET transactions/:id | Removed `a.is_active = true`, `i.is_archived = false` and `i.status IS DISTINCT FROM 'archived'` from the list, its count and the single-transaction lookup. |
| GET investments | Removed `i.is_archived = false` and `i.status IS DISTINCT FROM 'archived'` from both item joins. Restored the join only for item and client scope. The existing client-scope WHERE clause still checks the item archive flag. |
| GET liabilities | Removed `i.is_archived = false` and `i.status IS DISTINCT FROM 'archived'` from credit, student and mortgage queries. |
| GET export-client-data | Removed `is_archived = false` and `status IS DISTINCT FROM 'archived'` from the bank list, `is_active = true` from accounts, and `a.is_active = true` from transactions, credit, credit APRs, student loans, mortgages, holdings and investment transactions. |
| GET link-sessions | Removed `c.is_archived = false`. |
| POST plaid/link-token | Removed `is_archived = false` from the client lookup. Removed `is_archived = false` and `status IS DISTINCT FROM 'archived'` from the update-mode item lookup. |

## When closed accounts remain reachable

Removing a bank connection or archiving its client calls `archiveItem`, which sets the item archive flag and deactivates its accounts. It also sets closed_at on accounts that were active. The Plaid webhook sets accounts inactive on whole-item permission revocation, individual account revocation, and when a nonempty account-selection result omits a previously active account. The whole-item USER_PERMISSION_REVOKED webhook also writes the item status 'archived'. Staff archive actions use the separate is_archived flag.

Inactive accounts disappear from the client bank screen. For an active client, the ZIP can still include inactive accounts and archived connections. A direct transaction list request can still return an inactive account's transactions if the transaction rows pass the existing archive and removal filters. Individual account revocation leaves transaction history in place. Investment and liability reads keep their existing active-account checks.
