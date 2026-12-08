# API response inventory

The first data column describes sandbox before this patch. The last column traces reads in `frontend/src`. A service declaration alone does not establish a screen dependency. Paths below start at `/api`.

| Method and path | Previous successful response | Consumer and fields used |
| --- | --- | --- |
| GET clients | Client contact and filing data, sync status and dates, item counts, count and filters | ClientList and SendLinkDialog use clients with client_id, first_name, last_name, business_name, email, account_type, item_count and items_needing_attention. The list also checks four optional status flags that this query never supplied. |
| GET clients/:id | Client identity, contact and filing data, five tax rates/targets, income type, sync information and timestamps | ClientDetail, EditClientDialog and export use client_id, client_uuid, first_name, last_name, business_name, email, phone_number, account_type, fiscal_year_start_date and state. |
| POST / PUT clients | Creation returns client_id, client_uuid and message. Update returns client_id and message. | CreateClientDialog uses client_id. EditClientDialog checks success only. |
| DELETE clients/:id | message, client_id, client_name, deleted counts, plaid_removal counts, warning | ClientDetail displays warning if present. |
| GET clients/:id/items | items with item and institution identifiers, status, errors, dates, archive flag and account rows | ClientDetail uses item_id, institution_name, displayed prefix of plaid_item_id, status, last_error_code, last_error_message, consent_expiration_time, has_sync_updates, transactions_last_successful_update, created_at and accounts. It filters on is_archived and is_active. Account cards use account_id, account_name, official_name, account_type, account_subtype, current_balance and available_balance. |
| GET items/:id | Item row including cursor and nested account rows | getItem is declared in services/api.ts. No screen calls it. |
| DELETE items/:id | message, item_id, plaid_item_id, institution_name, plaid_removal, warning and deleted counts | ClientDetail reads warning. |
| POST plaid/link-token | hostedLinkUrl, linkToken, expiresAt, clientName, isUpdateMode, multiItemEnabled, accountSelectionEnabled, plus plaidUserId on creation | SendLinkDialog copies or opens hostedLinkUrl and displays expiresAt. |
| GET link-sessions | linkTokens with link and client identifiers, contact and session details, recommendation, summary and filters | ClientDetail shows last_session_status and created_at. |
| GET transactions | Selected transaction row with account, item, institution and client fields, pagination | ClientDetail and CategorySelector use transaction_id, transaction_date, merchant_name, original_description, merchant_logo_url, amount, pending, plaid_primary_category, plaid_detailed_category, plaid_confidence_score, category_verified, manually_verified, manual_primary_category, manual_detailed_category and pagination.total. |
| GET transactions/:id | All transaction columns plus account and institution context | getTransaction in services/transactions-api.ts has no screen caller. |
| Transaction category and verification writes | success, transaction_id, primary_category, detailed_category, manually_verified | ClientDetail refreshes after the request succeeds. |
| POST transactions/sync/:itemId | success, item_id, plaid_item_id, transactions counts, is_initial_sync, error | ClientDetail reads success, transactions.added, modified and removed, and error on failure. |
| POST transactions/sync and refresh | Bulk status, totals and per-item results, or refresh success, item_id and message | No bulk screen caller. ClientDetail checks refresh request status. |
| GET investments | holdings and transactions with security and account data, summary totals | InvestmentCards uses holding_id, quantity, institution_price, institution_price_as_of, institution_value, cost_basis, vested_quantity, vested_value and security (ticker_symbol, name, type, is_cash_equivalent, sector, industry, close_price, close_price_as_of, option_contract). Options display underlying_ticker, contract_type, strike_price and expiration_date. Transactions use investment_transaction_id, transaction_date, name, transaction_type, transaction_subtype, amount, price, quantity, fees and security ticker_symbol, name and type. |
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
