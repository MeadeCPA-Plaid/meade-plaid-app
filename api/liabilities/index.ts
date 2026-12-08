/**
 * Liabilities Endpoint
 * 
 * GET /api/liabilities?accountId=X - Get liability for specific account
 * GET /api/liabilities?itemId=X - Get all liabilities for an item
 * GET /api/liabilities?clientId=X - Get all liabilities for a client
 * 
 * @module liabilities
 */

import { AzureFunction, Context, HttpRequest } from '@azure/functions';
import { executeQuery } from '../shared/database';
import { requireAuth } from '../shared/auth';
import { serverError, allowOriginHeader } from '../shared/http';

// ============================================================================
// Types
// ============================================================================

interface CreditLiability {
    credit_liability_id: number;
    account_id: number;
    is_overdue: boolean;
    last_payment_amount: number | null;
    last_payment_date: string | null;
    last_statement_balance: number | null;
    last_statement_issue_date: string | null;
    minimum_payment_amount: number | null;
    next_payment_due_date: string | null;
    aprs: Apr[];
    // Joined fields
    account_name?: string;
    current_balance?: number;
}

interface Apr {
    apr_id: number;
    apr_percentage: number | null;
    apr_type: string | null;
    balance_subject_to_apr: number | null;
    interest_charge_amount: number | null;
}

interface StudentLiability {
    student_liability_id: number;
    account_id: number;
    account_number: string | null;
    loan_name: string | null;
    origination_date: string | null;
    origination_principal_amount: number | null;
    expected_payoff_date: string | null;
    guarantor: string | null;
    interest_rate_percentage: number | null;
    loan_status_type: string | null;
    loan_status_end_date: string | null;
    repayment_plan_type: string | null;
    repayment_plan_description: string | null;
    last_statement_balance: number | null;
    outstanding_interest_amount: number | null;
    is_overdue: boolean;
    last_payment_amount: number | null;
    last_payment_date: string | null;
    minimum_payment_amount: number | null;
    next_payment_due_date: string | null;
    ytd_interest_paid: number | null;
    ytd_principal_paid: number | null;
    // Joined fields
    account_name?: string;
    current_balance?: number;
}

interface MortgageLiability {
    mortgage_liability_id: number;
    account_id: number;
    account_number: string | null;
    loan_type_description: string | null;
    loan_term: string | null;
    origination_date: string | null;
    origination_principal_amount: number | null;
    maturity_date: string | null;
    interest_rate_percentage: number | null;
    interest_rate_type: string | null;
    property_address_street: string | null;
    property_address_city: string | null;
    property_address_region: string | null;
    property_address_postal_code: string | null;
    has_pmi: boolean | null;
    has_prepayment_penalty: boolean | null;
    escrow_balance: number | null;
    current_late_fee: number | null;
    past_due_amount: number | null;
    last_payment_amount: number | null;
    last_payment_date: string | null;
    next_monthly_payment: number | null;
    next_payment_due_date: string | null;
    ytd_interest_paid: number | null;
    ytd_principal_paid: number | null;
    // Joined fields
    account_name?: string;
    current_balance?: number;
}


// ============================================================================
// CORS
// ============================================================================

const corsHeaders = {
    ...allowOriginHeader(),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// ============================================================================
// Main Handler
// ============================================================================

const httpTrigger: AzureFunction = async function (
    context: Context,
    req: HttpRequest
): Promise<void> {
    if (req.method === 'OPTIONS') {
        context.res = { status: 200, headers: corsHeaders };
        return;
    }
    const principal = requireAuth(context, req, corsHeaders);
    if (!principal) return;

    try {
        const accountId = req.query.accountId ? parseInt(req.query.accountId, 10) : null;
        const itemId = req.query.itemId ? parseInt(req.query.itemId, 10) : null;
        const clientId = req.query.clientId ? parseInt(req.query.clientId, 10) : null;

        if (!accountId && !itemId && !clientId) {
            context.res = {
                status: 400,
                body: { error: 'Must provide accountId, itemId, or clientId' },
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            };
            return;
        }

        // Build WHERE clause based on params
        let whereClause = '';
        const params: unknown[] = [];

        if (accountId) {
            whereClause = 'a.account_id = $1';
            params.push(accountId);
        } else if (itemId) {
            whereClause = 'a.item_id = $1';
            params.push(itemId);
        } else if (clientId) {
            whereClause = 'i.client_id = $1';
            params.push(clientId);
        }

        // Fetch Credit Card liabilities
        const credit = await getCreditLiabilities(whereClause, params);

        // Fetch Student Loan liabilities
        const student = await getStudentLiabilities(whereClause, params);

        // Fetch Mortgage liabilities
        const mortgage = await getMortgageLiabilities(whereClause, params);

        context.res = {
            status: 200,
            body: { credit, student, mortgage },
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        };

    } catch (err) {
        serverError(context, 'Liabilities handler error', err, corsHeaders);
    }
};

// ============================================================================
// Query Functions
// ============================================================================

async function getCreditLiabilities(whereClause: string, params: unknown[]) {
    const result = await executeQuery<CreditLiability>(
        `SELECT 
            lc.credit_liability_id, lc.account_id,
            lc.is_overdue, lc.last_payment_amount, lc.last_payment_date,
            lc.last_statement_balance, lc.last_statement_issue_date,
            lc.minimum_payment_amount, lc.next_payment_due_date,
            a.account_name, a.current_balance
        FROM liabilities_credit lc
        JOIN accounts a ON lc.account_id = a.account_id
        JOIN items i ON a.item_id = i.item_id
        WHERE lc.is_archived = false AND a.is_active = true AND i.is_archived = false AND i.status IS DISTINCT FROM 'archived' AND ${whereClause}
        ORDER BY lc.credit_liability_id`,
        params
    );

    // Fetch APRs for each credit liability
    for (const credit of result.recordset) {
        const aprs = await executeQuery<Apr>(
            `SELECT apr_id, apr_percentage, apr_type, balance_subject_to_apr, interest_charge_amount
             FROM liabilities_credit_aprs WHERE credit_liability_id = $1`,
            [credit.credit_liability_id]
        );
        credit.aprs = aprs.recordset;
    }

    return result.recordset.map(row => ({
        account_id: row.account_id,
        account_name: row.account_name,
        is_overdue: row.is_overdue,
        current_balance: row.current_balance,
        minimum_payment_amount: row.minimum_payment_amount,
        next_payment_due_date: row.next_payment_due_date,
        last_payment_amount: row.last_payment_amount,
        last_payment_date: row.last_payment_date,
        last_statement_balance: row.last_statement_balance,
        last_statement_issue_date: row.last_statement_issue_date,
        aprs: row.aprs.map(apr => ({
            apr_percentage: apr.apr_percentage,
            apr_type: apr.apr_type,
            balance_subject_to_apr: apr.balance_subject_to_apr,
            interest_charge_amount: apr.interest_charge_amount,
        })),
    }));
}

async function getStudentLiabilities(whereClause: string, params: unknown[]) {
    const result = await executeQuery<StudentLiability>(
        `SELECT 
            ls.student_liability_id, ls.account_id,
            ls.account_number, ls.loan_name,
            ls.origination_date, ls.origination_principal_amount, ls.expected_payoff_date,
            ls.guarantor, ls.interest_rate_percentage,
            ls.loan_status_type, ls.loan_status_end_date,
            ls.repayment_plan_type, ls.repayment_plan_description,
            ls.last_statement_balance, ls.outstanding_interest_amount,
            ls.is_overdue, ls.last_payment_amount, ls.last_payment_date,
            ls.minimum_payment_amount, ls.next_payment_due_date,
            ls.ytd_interest_paid, ls.ytd_principal_paid,
            a.account_name, a.current_balance
        FROM liabilities_student ls
        JOIN accounts a ON ls.account_id = a.account_id
        JOIN items i ON a.item_id = i.item_id
        WHERE ls.is_archived = false AND a.is_active = true AND i.is_archived = false AND i.status IS DISTINCT FROM 'archived' AND ${whereClause}
        ORDER BY ls.student_liability_id`,
        params
    );

    return result.recordset.map(row => ({
        account_id: row.account_id,
        loan_name: row.loan_name,
        account_name: row.account_name,
        is_overdue: row.is_overdue,
        account_number: row.account_number,
        current_balance: row.current_balance,
        interest_rate_percentage: row.interest_rate_percentage,
        next_payment_due_date: row.next_payment_due_date,
        minimum_payment_amount: row.minimum_payment_amount,
        loan_status_type: row.loan_status_type,
        repayment_plan_type: row.repayment_plan_type,
        outstanding_interest_amount: row.outstanding_interest_amount,
        expected_payoff_date: row.expected_payoff_date,
        ytd_interest_paid: row.ytd_interest_paid,
        ytd_principal_paid: row.ytd_principal_paid,
        origination_date: row.origination_date,
        origination_principal_amount: row.origination_principal_amount,
        guarantor: row.guarantor,
    }));
}

async function getMortgageLiabilities(whereClause: string, params: unknown[]) {
    const result = await executeQuery<MortgageLiability>(
        `SELECT 
            lm.mortgage_liability_id, lm.account_id,
            lm.account_number, lm.loan_type_description, lm.loan_term,
            lm.origination_date, lm.origination_principal_amount, lm.maturity_date,
            lm.interest_rate_percentage, lm.interest_rate_type,
            lm.property_address_street, lm.property_address_city,
            lm.property_address_region, lm.property_address_postal_code,
            lm.has_pmi, lm.has_prepayment_penalty, lm.escrow_balance,
            lm.current_late_fee, lm.past_due_amount,
            lm.last_payment_amount, lm.last_payment_date,
            lm.next_monthly_payment, lm.next_payment_due_date,
            lm.ytd_interest_paid, lm.ytd_principal_paid,
            a.account_name, a.current_balance
        FROM liabilities_mortgage lm
        JOIN accounts a ON lm.account_id = a.account_id
        JOIN items i ON a.item_id = i.item_id
        WHERE lm.is_archived = false AND a.is_active = true AND i.is_archived = false AND i.status IS DISTINCT FROM 'archived' AND ${whereClause}
        ORDER BY lm.mortgage_liability_id`,
        params
    );

    return result.recordset.map(row => ({
        account_id: row.account_id,
        past_due_amount: row.past_due_amount,
        current_late_fee: row.current_late_fee,
        account_name: row.account_name,
        loan_type_description: row.loan_type_description,
        account_number: row.account_number,
        current_balance: row.current_balance,
        next_monthly_payment: row.next_monthly_payment,
        next_payment_due_date: row.next_payment_due_date,
        interest_rate_percentage: row.interest_rate_percentage,
        interest_rate_type: row.interest_rate_type,
        loan_term: row.loan_term,
        maturity_date: row.maturity_date,
        escrow_balance: row.escrow_balance,
        last_payment_amount: row.last_payment_amount,
        last_payment_date: row.last_payment_date,
        origination_principal_amount: row.origination_principal_amount,
        origination_date: row.origination_date,
        has_pmi: row.has_pmi,
        has_prepayment_penalty: row.has_prepayment_penalty,
        ytd_interest_paid: row.ytd_interest_paid,
        ytd_principal_paid: row.ytd_principal_paid,
        property_address_street: row.property_address_street,
        property_address_city: row.property_address_city,
        property_address_region: row.property_address_region,
        property_address_postal_code: row.property_address_postal_code,
    }));
}

export default httpTrigger;