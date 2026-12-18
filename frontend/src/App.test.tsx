import { fireEvent, render, screen } from '@testing-library/react';
import App from './App';

jest.mock('./pages/PlaidDashboard', () => ({ PlaidDashboard: () => <div>Staff dashboard</div> }));
jest.mock('./Components/ParticlesBackground', () => () => null);

const originalFetch = global.fetch;
const fetchIdentity = jest.fn();

beforeEach(() => {
  window.history.replaceState({}, '', '/bank');
  global.fetch = fetchIdentity;
  fetchIdentity.mockReset();
});

afterEach(() => { global.fetch = originalFetch; });

test('shows loading, then the verified email and Access sign-out action', async () => {
  fetchIdentity.mockResolvedValue({ ok: true, json: async () => ({ email: 'Staff@Example.org' }) });
  render(<App />);
  expect(screen.getByText(/Loading/i)).toBeInTheDocument();
  expect(await screen.findByText('staff@example.org')).toBeInTheDocument();
  expect(fetchIdentity).toHaveBeenCalledWith('/cdn-cgi/access/get-identity', { cache: 'no-store' });
  expect(screen.getByText('Staff dashboard')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }));
  expect(screen.getByText('Sign Out').closest('a')).toHaveAttribute('href', '/cdn-cgi/access/logout');
});

test.each([false, true])('denies staff pages when identity is unavailable (ok=%s)', async ok => {
  fetchIdentity.mockResolvedValue({ ok, json: async () => ({}) });
  render(<App />);
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.queryByText('Staff dashboard')).toBeNull();
});

test.each([
  ['/access-denied', 'Access denied'],
  ['/bank/link-complete', 'Bank Connected Successfully'],
])('opens %s without requesting a staff identity', (path, title) => {
  window.history.replaceState({}, '', path);
  render(<App />);
  expect(screen.getByText(title)).toBeInTheDocument();
  expect(fetchIdentity).not.toHaveBeenCalled();
});
