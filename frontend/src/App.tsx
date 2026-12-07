/**
 * Main App Component - with routing for Document Upload and Bank Connections
 * REPLACE your existing src/App.tsx with this file
 */

import { useEffect, useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { Box, Typography, Card, AppBar, Toolbar, Avatar, Menu, MenuItem as MenuItemComponent, IconButton } from '@mui/material';
import { AccountCircle, ExitToApp } from '@mui/icons-material';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';

import { professionalTheme } from './theme';
import ParticlesBackground from './Components/ParticlesBackground';
import { PlaidDashboard } from './pages/PlaidDashboard';
import LinkComplete from './pages/LinkComplete';

const Navigation = ({ email }: { email: string }) => {
    const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null);

    const handleMenuOpen = (event: React.MouseEvent<HTMLElement>) => setAnchorEl(event.currentTarget);
    const handleMenuClose = () => setAnchorEl(null);

    return (
        <AppBar position="fixed" elevation={0} sx={{ backgroundColor: 'rgba(255, 255, 255, 0.95)', backdropFilter: 'blur(10px)', borderBottom: '1px solid rgba(232, 231, 231, 0.47)' }}>
            <Toolbar variant="dense" sx={{ minHeight: 48 }}>
                <Box component="img" src="/images/tohsi_logo_png_trans_white.png" alt="Company Logo" sx={{ height: 40, width: 'auto', mr: 2, objectFit: 'contain' }} />
                <Typography variant="h6" sx={{ fontFamily: '"Inter", sans-serif', fontWeight: 600, fontSize: '1.25rem', color: 'text.primary', mr: 4 }}>Meade CPA</Typography>
                <Box sx={{ flex: 1 }} />
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                    <Typography variant="body2" color="text.secondary">{email}</Typography>
                    <IconButton aria-label="Account menu" onClick={handleMenuOpen} sx={{ p: 0 }}><Avatar sx={{ width: 32, height: 32, bgcolor: 'primary.main' }}><AccountCircle /></Avatar></IconButton>
                    <Menu anchorEl={anchorEl} open={Boolean(anchorEl)} onClose={handleMenuClose} anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}>
                        <MenuItemComponent component="a" href="/cdn-cgi/access/logout"><ExitToApp sx={{ mr: 1 }} />Sign Out</MenuItemComponent>
                    </Menu>
                </Box>
            </Toolbar>
        </AppBar>
    );
};

function App() {
    const [email, setEmail] = useState('');
    const [isLoading, setIsLoading] = useState(true);
    const pathname = window.location.pathname.replace(/\/$/, '');
    const publicPage = pathname === '/bank/link-complete' || pathname === '/access-denied';

    useEffect(() => {
        if (publicPage) return;
        let active = true;
        async function loadIdentity() {
            try {
                const response = await fetch('/cdn-cgi/access/get-identity', { cache: 'no-store' });
                if (!response.ok) return;
                const identity = await response.json();
                if (active && typeof identity?.email === 'string') setEmail(identity.email.trim().toLowerCase());
            } catch {
                // A failed identity request leaves the staff pages closed.
            } finally {
                if (active) setIsLoading(false);
            }
        }
        loadIdentity();
        return () => { active = false; };
    }, [publicPage]);

    if (!publicPage && isLoading) {
        return (
            <ThemeProvider theme={professionalTheme}>
                <CssBaseline />
                <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', backgroundColor: '#f5f5f5' }}>
                    <Typography variant="h6">Loading...</Typography>
                </Box>
            </ThemeProvider>
        );
    }

    if (pathname === '/bank/link-complete') {
        return (
            <ThemeProvider theme={professionalTheme}>
                <CssBaseline />
                <LinkComplete />
            </ThemeProvider>
        );
    }

    if (pathname === '/access-denied' || !email) {
        return (
            <ThemeProvider theme={professionalTheme}>
                <CssBaseline />
                <ParticlesBackground />
                <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', position: 'relative', zIndex: 1 }}>
                    <Card sx={{ p: 4, maxWidth: 400, width: '100%', textAlign: 'center', backgroundColor: 'rgba(255, 255, 255, 0.95)', backdropFilter: 'blur(10px)' }}>
                        <Typography variant="h4" gutterBottom>Access denied</Typography>
                        <Typography variant="body1" color="text.secondary" sx={{ mb: 3 }}>Your staff session could not be verified. Contact your administrator if you need access.</Typography>
                    </Card>
                </Box>
            </ThemeProvider>
        );
    }

    return (
        <ThemeProvider theme={professionalTheme}>
            <CssBaseline />
            <Router>
                <ParticlesBackground />
                <Box sx={{ position: 'relative', zIndex: 1, minHeight: '100vh', backgroundColor: 'transparent' }}>
                    <Navigation email={email} />
                    <Box sx={{ pt: 7, minHeight: '100vh', backgroundColor: 'transparent' }}>
                        <Routes>
                            <Route path="/" element={<Navigate to="/bank" replace />} />
                            <Route path="/bank/*" element={<PlaidDashboard />} />
                            <Route path="*" element={<Navigate to="/" replace />} />
                        </Routes>
                    </Box>
                </Box>
            </Router>
        </ThemeProvider>
    );
}

export default App;
