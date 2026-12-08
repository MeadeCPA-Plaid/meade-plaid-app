/**
 * TypeScript types for Plaid integration frontend
 * @module types/plaid
 */

export type AccountType = 'sole_proprietor' | 'partnership' | 's_corp' | 'c_corp' | 'llc' | 'personal';

export interface ClientContact {
    client_id: number;
    first_name: string;
    last_name: string;
    business_name: string | null;
    email: string;
    phone_number: string | null;
    account_type: AccountType;
}

export interface Client extends ClientContact {
    client_uuid: string;
    fiscal_year_start_date: string;
    state: string;
}

export interface ClientWithAlerts extends ClientContact {
    item_count: number;
    items_needing_attention: number;
    has_login_required?: boolean;
    has_needs_update?: boolean;
    has_error?: boolean;
    has_pending_sync?: boolean;
}

export type ItemStatus = 'active' | 'login_required' | 'needs_update' | 'error';

export interface Item {
    item_id: number;
    plaid_item_id: string;
    institution_name: string | null;
    status: ItemStatus;
    last_error_code: string | null;
    last_error_message: string | null;
    consent_expiration_time: string | null;
    transactions_last_successful_update: string | null;
    has_sync_updates: boolean;
    liabilities_error_code?: string | null;
    created_at: string;
}

export interface ItemWithAccounts extends Item {
    accounts: Account[];
}

export type PlaidAccountType = 'depository' | 'credit' | 'loan' | 'investment' | 'other';
export type PlaidAccountSubtype = 'checking' | 'savings' | 'cd' | 'money market' | 'credit card' | 'line of credit' | 'auto' | 'mortgage' | 'student' | '401k' | 'ira' | 'brokerage' | string;

export interface Account {
    account_id: number;
    account_name: string | null;
    official_name: string | null;
    account_type: PlaidAccountType;
    account_subtype: PlaidAccountSubtype | null;
    current_balance: number | null;
    available_balance: number | null;
}

export interface CreateLinkTokenRequest {
    clientId: number;
    itemId?: number;
    accountSelectionEnabled?: boolean;
}

export interface CreateLinkTokenResponse {
    hostedLinkUrl: string;
    expiresAt: string;
}

export interface ApiError {
    error: string;
    message?: string;
    details?: unknown;
}

export interface ClientsResponse {
    clients: ClientWithAlerts[];
}

export interface ClientItemsResponse {
    client: Client;
    items: ItemWithAccounts[];
}

// Actual API response (items endpoint doesn't include client)
interface ItemsOnlyResponse {
    items: ItemWithAccounts[];
}