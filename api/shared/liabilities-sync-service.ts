/**
 * Liabilities Sync Service
 * 
 * Fetches liability data from Plaid and syncs to database.
 * Handles credit cards, student loans, and mortgages.
 * 
 * @module shared/liabilities-sync-service
 */

import { Context } from '@azure/functions';
import { PlaidApi, CreditCardLiability, StudentLoan, MortgageLiability } from 'plaid';
import { executeQuery } from './database';
import { logError } from './safe-log';

// ============================================================================
// Types
// ============================================================================

interface SyncResult {
    success: boolean;
    item_id: number;
    credit: { added: number; updated: number; removed: number };
    student: { added: number; updated: number; removed: number };
    mortgage: { added: number; updated: number; removed: number };
    error?: string;
}

interface AccountMapping {
    account_id: number;
    plaid_account_id: string;
}

// ============================================================================
// Main Sync Function
// ============================================================================

/**
 * Sync liabilities for an item from Plaid
 */
export async function syncLiabilitiesForItem(
    plaidClient: PlaidApi,
    itemId: number,
    accessToken: string,
    context: Context
): Promise<SyncResult> {
    const result: SyncResult = {
        success: false,
        item_id: itemId,
        credit: { added: 0, updated: 0, removed: 0 },
        student: { added: 0, updated: 0, removed: 0 },
        mortgage: { added: 0, updated: 0, removed: 0 },
    };

    try {
        context.log(`Syncing liabilities for item ${itemId}`);

        // 1. Call Plaid /liabilities/get
        const response = await plaidClient.liabilitiesGet({
            access_token: accessToken,
        });

        const liabilities = response.data.liabilities;
        context.log(`Plaid returned: ${liabilities.credit?.length || 0} credit, ${liabilities.student?.length || 0} student, ${liabilities.mortgage?.length || 0} mortgage`);

        // 2. Get account mapping (plaid_account_id → our account_id)
        const accountMap = await getAccountMapping(itemId);

        // 3. Process each liability type
        if (liabilities.credit && liabilities.credit.length > 0) {
            result.credit = await processCreditCards(liabilities.credit, accountMap, itemId, context);
        }

        if (liabilities.student && liabilities.student.length > 0) {
            result.student = await processStudentLoans(liabilities.student, accountMap, itemId, context);
        }

        if (liabilities.mortgage && liabilities.mortgage.length > 0) {
            result.mortgage = await processMortgages(liabilities.mortgage, accountMap, itemId, context);
        }

        // 4. Update item's last sync time
        await executeQuery(
            `UPDATE items SET liabilities_last_successful_update = now(), liabilities_error_code = NULL, updated_at = now() WHERE item_id = $1`,
            [itemId]
        );

        result.success = true;
        context.log(`Liabilities sync complete for item ${itemId}`);

    } catch (err: any) {
        logError(context, `Liabilities sync failed for item ${itemId}`, err);
        
        // Extract Plaid error details
        const plaidErrorCode = err.response?.data?.error_code;
        
        if (plaidErrorCode === 'PRODUCTS_NOT_SUPPORTED') {
            result.error = 'PRODUCTS_NOT_SUPPORTED';
            // Store error on item so frontend knows liabilities aren't available
            await executeQuery(
                `UPDATE items SET liabilities_error_code = $1, updated_at = now() WHERE item_id = $2`,
                ['PRODUCTS_NOT_SUPPORTED', itemId]
            );
            context.log(`Liabilities sync: Institution does not support liabilities product`);
        } else {
            result.error = plaidErrorCode || err.message || 'Unknown error';
            // Store other errors too
            if (plaidErrorCode) {
                await executeQuery(
                    `UPDATE items SET liabilities_error_code = $1, updated_at = now() WHERE item_id = $2`,
                    [plaidErrorCode, itemId]
                );
            }
        }
    }

    return result;
}

// ============================================================================
// Account Mapping
// ============================================================================

async function getAccountMapping(itemId: number): Promise<Map<string, number>> {
    const accounts = await executeQuery<AccountMapping>(
        `SELECT account_id, plaid_account_id FROM accounts WHERE item_id = $1 AND is_active = true`,
        [itemId]
    );

    const map = new Map<string, number>();
    for (const acc of accounts.recordset) {
        map.set(acc.plaid_account_id, acc.account_id);
    }
    return map;
}

// ============================================================================
// Credit Card Processing
// ============================================================================

async function processCreditCards(
    creditCards: CreditCardLiability[],
    accountMap: Map<string, number>,
    itemId: number,
    context: Context
): Promise<{ added: number; updated: number; removed: number }> {
    const stats = { added: 0, updated: 0, removed: 0 };
    const processedAccountIds: number[] = [];

    for (const cc of creditCards) {
        if (!cc.account_id) {
            context.log.warn(`Credit card missing account_id, skipping`);
            continue;
        }
        const accountId = accountMap.get(cc.account_id);
        if (!accountId) {
            context.log.warn(`No account mapping for credit card account ${cc.account_id}`);
            continue;
        }

        processedAccountIds.push(accountId);

        // Check if exists
        const existing = await executeQuery<{ credit_liability_id: number }>(
            `SELECT credit_liability_id FROM liabilities_credit WHERE account_id = $1 AND is_archived = false`,
            [accountId]
        );

        if (existing.recordset.length > 0) {
            // UPDATE
            await updateCreditCard(existing.recordset[0].credit_liability_id, cc);
            stats.updated++;
        } else {
            // INSERT
            await insertCreditCard(accountId, cc);
            stats.added++;
        }
    }

    // Soft delete any credit liabilities for this item that weren't in the response
    if (processedAccountIds.length > 0) {
        const removed = await executeQuery(
            `UPDATE liabilities_credit lc
             SET is_archived = true, archived_at = now(), archive_reason = 'not_in_plaid_response'
             FROM accounts a
             WHERE lc.account_id = a.account_id AND a.item_id = $1
               AND lc.is_archived = false
               AND lc.account_id <> ALL($2::integer[])`,
            [itemId, processedAccountIds]
        );
        stats.removed = removed.rowsAffected?.[0] || 0;
    }

    return stats;
}

async function insertCreditCard(accountId: number, cc: CreditCardLiability): Promise<number> {
    const result = await executeQuery<{ credit_liability_id: number }>(
        `INSERT INTO liabilities_credit (
            account_id, is_overdue, last_payment_amount, last_payment_date,
            last_statement_balance, last_statement_issue_date,
            minimum_payment_amount, next_payment_due_date
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6,
            $7, $8
        )
        RETURNING credit_liability_id`,
        [
            accountId,
            cc.is_overdue || false,
            cc.last_payment_amount,
            cc.last_payment_date,
            cc.last_statement_balance,
            cc.last_statement_issue_date,
            cc.minimum_payment_amount,
            cc.next_payment_due_date,
        ]
    );

    const creditLiabilityId = result.recordset[0].credit_liability_id;

    // Insert APRs
    if (cc.aprs && cc.aprs.length > 0) {
        for (const apr of cc.aprs) {
            await executeQuery(
                `INSERT INTO liabilities_credit_aprs (
                    credit_liability_id, apr_percentage, apr_type,
                    balance_subject_to_apr, interest_charge_amount
                )
                VALUES ($1, $2, $3, $4, $5)`,
                [
                    creditLiabilityId,
                    apr.apr_percentage,
                    apr.apr_type,
                    apr.balance_subject_to_apr,
                    apr.interest_charge_amount,
                ]
            );
        }
    }

    return creditLiabilityId;
}

async function updateCreditCard(creditLiabilityId: number, cc: CreditCardLiability): Promise<void> {
    await executeQuery(
        `UPDATE liabilities_credit SET
            is_overdue = $1,
            last_payment_amount = $2,
            last_payment_date = $3,
            last_statement_balance = $4,
            last_statement_issue_date = $5,
            minimum_payment_amount = $6,
            next_payment_due_date = $7,
            updated_at = now()
        WHERE credit_liability_id = $8`,
        [
            cc.is_overdue || false,
            cc.last_payment_amount,
            cc.last_payment_date,
            cc.last_statement_balance,
            cc.last_statement_issue_date,
            cc.minimum_payment_amount,
            cc.next_payment_due_date,
            creditLiabilityId,
        ]
    );

    // Replace APRs (delete and re-insert)
    await executeQuery(
        `DELETE FROM liabilities_credit_aprs WHERE credit_liability_id = $1`,
        [creditLiabilityId]
    );

    if (cc.aprs && cc.aprs.length > 0) {
        for (const apr of cc.aprs) {
            await executeQuery(
                `INSERT INTO liabilities_credit_aprs (
                    credit_liability_id, apr_percentage, apr_type,
                    balance_subject_to_apr, interest_charge_amount
                )
                VALUES ($1, $2, $3, $4, $5)`,
                [
                    creditLiabilityId,
                    apr.apr_percentage,
                    apr.apr_type,
                    apr.balance_subject_to_apr,
                    apr.interest_charge_amount,
                ]
            );
        }
    }
}

// ============================================================================
// Student Loan Processing
// ============================================================================

async function processStudentLoans(
    studentLoans: StudentLoan[],
    accountMap: Map<string, number>,
    itemId: number,
    context: Context
): Promise<{ added: number; updated: number; removed: number }> {
    const stats = { added: 0, updated: 0, removed: 0 };
    const processedAccountIds: number[] = [];

    for (const loan of studentLoans) {
        if (!loan.account_id) {
            context.log.warn(`Student loan missing account_id, skipping`);
            continue;
        }
        const accountId = accountMap.get(loan.account_id);
        if (!accountId) {
            context.log.warn(`No account mapping for student loan account ${loan.account_id}`);
            continue;
        }

        processedAccountIds.push(accountId);

        // Check if exists
        const existing = await executeQuery<{ student_liability_id: number }>(
            `SELECT student_liability_id FROM liabilities_student WHERE account_id = $1 AND is_archived = false`,
            [accountId]
        );

        if (existing.recordset.length > 0) {
            await updateStudentLoan(existing.recordset[0].student_liability_id, loan);
            stats.updated++;
        } else {
            await insertStudentLoan(accountId, loan);
            stats.added++;
        }
    }

    // Soft delete removed
    if (processedAccountIds.length > 0) {
        const removed = await executeQuery(
            `UPDATE liabilities_student ls
             SET is_archived = true, archived_at = now(), archive_reason = 'not_in_plaid_response'
             FROM accounts a
             WHERE ls.account_id = a.account_id AND a.item_id = $1
               AND ls.is_archived = false
               AND ls.account_id <> ALL($2::integer[])`,
            [itemId, processedAccountIds]
        );
        stats.removed = removed.rowsAffected?.[0] || 0;
    }

    return stats;
}

async function insertStudentLoan(accountId: number, loan: StudentLoan): Promise<void> {
    await executeQuery(
        `INSERT INTO liabilities_student (
            account_id, account_number, loan_name,
            origination_date, origination_principal_amount, expected_payoff_date,
            guarantor, interest_rate_percentage,
            loan_status_type, loan_status_end_date,
            repayment_plan_type, repayment_plan_description,
            outstanding_interest_amount,
            is_overdue, last_payment_amount, last_payment_date,
            minimum_payment_amount, next_payment_due_date,
            ytd_interest_paid, ytd_principal_paid,
            servicer_address_city, servicer_address_country,
            servicer_address_postal_code, servicer_address_region, servicer_address_street,
            disbursement_dates
        )
        VALUES (
            $1, $2, $3,
            $4, $5, $6,
            $7, $8,
            $9, $10,
            $11, $12,
            $13,
            $14, $15, $16,
            $17, $18,
            $19, $20,
            $21, $22,
            $23, $24, $25,
            $26
        )`,
        [
            accountId,
            loan.account_number,
            loan.loan_name,
            loan.origination_date,
            loan.origination_principal_amount,
            loan.expected_payoff_date,
            loan.guarantor,
            loan.interest_rate_percentage,
            loan.loan_status?.type,
            loan.loan_status?.end_date,
            loan.repayment_plan?.type,
            loan.repayment_plan?.description,
            loan.outstanding_interest_amount,
            loan.is_overdue || false,
            loan.last_payment_amount,
            loan.last_payment_date,
            loan.minimum_payment_amount,
            loan.next_payment_due_date,
            loan.ytd_interest_paid,
            loan.ytd_principal_paid,
            loan.servicer_address?.city,
            loan.servicer_address?.country,
            loan.servicer_address?.postal_code,
            loan.servicer_address?.region,
            loan.servicer_address?.street,
            loan.disbursement_dates ? JSON.stringify(loan.disbursement_dates) : null,
        ]
    );
}

async function updateStudentLoan(studentLiabilityId: number, loan: StudentLoan): Promise<void> {
    await executeQuery(
        `UPDATE liabilities_student SET
            account_number = $1, loan_name = $2,
            origination_date = $3, origination_principal_amount = $4,
            expected_payoff_date = $5, guarantor = $6,
            interest_rate_percentage = $7,
            loan_status_type = $8, loan_status_end_date = $9,
            repayment_plan_type = $10, repayment_plan_description = $11,
            outstanding_interest_amount = $12,
            is_overdue = $13, last_payment_amount = $14,
            last_payment_date = $15, minimum_payment_amount = $16,
            next_payment_due_date = $17,
            ytd_interest_paid = $18, ytd_principal_paid = $19,
            servicer_address_city = $20, servicer_address_country = $21,
            servicer_address_postal_code = $22, servicer_address_region = $23,
            servicer_address_street = $24,
            disbursement_dates = $25,
            updated_at = now()
        WHERE student_liability_id = $26`,
        [
            loan.account_number,
            loan.loan_name,
            loan.origination_date,
            loan.origination_principal_amount,
            loan.expected_payoff_date,
            loan.guarantor,
            loan.interest_rate_percentage,
            loan.loan_status?.type,
            loan.loan_status?.end_date,
            loan.repayment_plan?.type,
            loan.repayment_plan?.description,
            loan.outstanding_interest_amount,
            loan.is_overdue || false,
            loan.last_payment_amount,
            loan.last_payment_date,
            loan.minimum_payment_amount,
            loan.next_payment_due_date,
            loan.ytd_interest_paid,
            loan.ytd_principal_paid,
            loan.servicer_address?.city,
            loan.servicer_address?.country,
            loan.servicer_address?.postal_code,
            loan.servicer_address?.region,
            loan.servicer_address?.street,
            loan.disbursement_dates ? JSON.stringify(loan.disbursement_dates) : null,
            studentLiabilityId,
        ]
    );
}

// ============================================================================
// Mortgage Processing
// ============================================================================

async function processMortgages(
    mortgages: MortgageLiability[],
    accountMap: Map<string, number>,
    itemId: number,
    context: Context
): Promise<{ added: number; updated: number; removed: number }> {
    const stats = { added: 0, updated: 0, removed: 0 };
    const processedAccountIds: number[] = [];

    for (const mortgage of mortgages) {
        if (!mortgage.account_id) {
            context.log.warn(`Mortgage missing account_id, skipping`);
            continue;
        }
        const accountId = accountMap.get(mortgage.account_id);
        if (!accountId) {
            context.log.warn(`No account mapping for mortgage account ${mortgage.account_id}`);
            continue;
        }

        processedAccountIds.push(accountId);

        const existing = await executeQuery<{ mortgage_liability_id: number }>(
            `SELECT mortgage_liability_id FROM liabilities_mortgage WHERE account_id = $1 AND is_archived = false`,
            [accountId]
        );

        if (existing.recordset.length > 0) {
            await updateMortgage(existing.recordset[0].mortgage_liability_id, mortgage);
            stats.updated++;
        } else {
            await insertMortgage(accountId, mortgage);
            stats.added++;
        }
    }

    // Soft delete removed
    if (processedAccountIds.length > 0) {
        const removed = await executeQuery(
            `UPDATE liabilities_mortgage lm
             SET is_archived = true, archived_at = now(), archive_reason = 'not_in_plaid_response'
             FROM accounts a
             WHERE lm.account_id = a.account_id AND a.item_id = $1
               AND lm.is_archived = false
               AND lm.account_id <> ALL($2::integer[])`,
            [itemId, processedAccountIds]
        );
        stats.removed = removed.rowsAffected?.[0] || 0;
    }

    return stats;
}

async function insertMortgage(accountId: number, m: MortgageLiability): Promise<void> {
    await executeQuery(
        `INSERT INTO liabilities_mortgage (
            account_id, account_number, loan_type_description, loan_term,
            origination_date, origination_principal_amount, maturity_date,
            interest_rate_percentage, interest_rate_type,
            property_address_city, property_address_country,
            property_address_postal_code, property_address_region, property_address_street,
            has_pmi, has_prepayment_penalty, escrow_balance,
            current_late_fee, past_due_amount,
            last_payment_amount, last_payment_date,
            next_monthly_payment, next_payment_due_date,
            ytd_interest_paid, ytd_principal_paid
        )
        VALUES (
            $1, $2, $3, $4,
            $5, $6, $7,
            $8, $9,
            $10, $11, $12, $13, $14,
            $15, $16, $17,
            $18, $19,
            $20, $21,
            $22, $23,
            $24, $25
        )`,
        [
            accountId,
            m.account_number,
            m.loan_type_description,
            m.loan_term,
            m.origination_date,
            m.origination_principal_amount,
            m.maturity_date,
            m.interest_rate?.percentage,
            m.interest_rate?.type,
            m.property_address?.city,
            m.property_address?.country,
            m.property_address?.postal_code,
            m.property_address?.region,
            m.property_address?.street,
            m.has_pmi,
            m.has_prepayment_penalty,
            m.escrow_balance,
            m.current_late_fee,
            m.past_due_amount,
            m.last_payment_amount,
            m.last_payment_date,
            m.next_monthly_payment,
            m.next_payment_due_date,
            m.ytd_interest_paid,
            m.ytd_principal_paid,
        ]
    );
}

async function updateMortgage(mortgageLiabilityId: number, m: MortgageLiability): Promise<void> {
    await executeQuery(
        `UPDATE liabilities_mortgage SET
            account_number = $1, loan_type_description = $2, loan_term = $3,
            origination_date = $4, origination_principal_amount = $5,
            maturity_date = $6,
            interest_rate_percentage = $7, interest_rate_type = $8,
            property_address_city = $9, property_address_country = $10,
            property_address_postal_code = $11, property_address_region = $12,
            property_address_street = $13,
            has_pmi = $14, has_prepayment_penalty = $15, escrow_balance = $16,
            current_late_fee = $17,
            past_due_amount = $18,
            last_payment_amount = $19, last_payment_date = $20,
            next_monthly_payment = $21, next_payment_due_date = $22,
            ytd_interest_paid = $23, ytd_principal_paid = $24,
            updated_at = now()
        WHERE mortgage_liability_id = $25`,
        [
            m.account_number,
            m.loan_type_description,
            m.loan_term,
            m.origination_date,
            m.origination_principal_amount,
            m.maturity_date,
            m.interest_rate?.percentage,
            m.interest_rate?.type,
            m.property_address?.city,
            m.property_address?.country,
            m.property_address?.postal_code,
            m.property_address?.region,
            m.property_address?.street,
            m.has_pmi,
            m.has_prepayment_penalty,
            m.escrow_balance,
            m.current_late_fee,
            m.past_due_amount,
            m.last_payment_amount,
            m.last_payment_date,
            m.next_monthly_payment,
            m.next_payment_due_date,
            m.ytd_interest_paid,
            m.ytd_principal_paid,
            mortgageLiabilityId,
        ]
    );
}

// ============================================================================
// Cascade Archive Functions (called when item/account is archived)
// ============================================================================

/**
 * Archive all liabilities for an item
 */
export async function archiveLiabilitiesForItem(itemId: number, reason: string): Promise<void> {
    // Credit
    await executeQuery(
        `UPDATE liabilities_credit lc SET is_archived = true, archived_at = now(), archive_reason = $1
         FROM accounts a
         WHERE lc.account_id = a.account_id AND a.item_id = $2 AND lc.is_archived = false`,
        [reason, itemId]
    );

    // Student
    await executeQuery(
        `UPDATE liabilities_student ls SET is_archived = true, archived_at = now(), archive_reason = $1
         FROM accounts a
         WHERE ls.account_id = a.account_id AND a.item_id = $2 AND ls.is_archived = false`,
        [reason, itemId]
    );

    // Mortgage
    await executeQuery(
        `UPDATE liabilities_mortgage lm SET is_archived = true, archived_at = now(), archive_reason = $1
         FROM accounts a
         WHERE lm.account_id = a.account_id AND a.item_id = $2 AND lm.is_archived = false`,
        [reason, itemId]
    );
}

/**
 * Archive all liabilities for specific accounts
 */
export async function archiveLiabilitiesForAccounts(accountIds: number[], reason: string): Promise<void> {
    if (accountIds.length === 0) return;
    

    await executeQuery(
        `UPDATE liabilities_credit SET is_archived = true, archived_at = now(), archive_reason = $1
         WHERE account_id = ANY($2::integer[]) AND is_archived = false`,
        [reason, accountIds]
    );

    await executeQuery(
        `UPDATE liabilities_student SET is_archived = true, archived_at = now(), archive_reason = $1
         WHERE account_id = ANY($2::integer[]) AND is_archived = false`,
        [reason, accountIds]
    );

    await executeQuery(
        `UPDATE liabilities_mortgage SET is_archived = true, archived_at = now(), archive_reason = $1
         WHERE account_id = ANY($2::integer[]) AND is_archived = false`,
        [reason, accountIds]
    );
}