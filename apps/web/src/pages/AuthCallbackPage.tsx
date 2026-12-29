import React, { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

const ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'GitHub sign-in was cancelled. You can try again whenever you are ready.',
  invalid_state: 'Your sign-in session expired or did not match this browser. Please try signing in again.',
  invalid_callback: 'The OAuth callback was missing required parameters. Please try again.',
  unauthorized_account: 'This GitHub account is not authorized for this private ReviewRelay instance.',
  oauth_failed: 'GitHub OAuth returned an error. Please try again.',
  auth_failed: 'Authentication failed. Check your GitHub OAuth configuration and try again.',
};

export const AuthCallbackPage: React.FC = () => {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { refetchUser } = useAuth();
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const status = params.get('status');
    const reason = params.get('reason') || 'auth_failed';

    if (status === 'error') {
      setErrorMsg(ERROR_MESSAGES[reason] || ERROR_MESSAGES.auth_failed);
      return;
    }

    if (status === 'ok') {
      let active = true;
      refetchUser().then((loadedUser) => {
        if (!active) return;
        if (loadedUser) {
          navigate('/overview', { replace: true });
        } else {
          setErrorMsg('Session cookie could not be verified. Ensure cookies are enabled and try again.');
        }
      });
      return () => {
        active = false;
      };
    }

    navigate('/', { replace: true });
  }, [params, navigate, refetchUser]);

  if (errorMsg) {
    return (
      <div className="min-h-screen bg-surface-light dark:bg-surface-dark flex items-center justify-center p-6">
        <div className="max-w-md w-full border border-red-500/30 bg-red-500/5 rounded-md p-6 space-y-4 text-center">
          <div className="text-xs font-mono uppercase tracking-wider text-red-600 dark:text-red-400">
            Sign-In Error
          </div>
          <p className="text-sm text-ink-light dark:text-ink-dark">{errorMsg}</p>
          <Link
            to="/"
            className="inline-flex items-center justify-center px-4 py-2 text-xs font-medium rounded bg-ochre-500 text-white hover:bg-ochre-600 transition-colors"
          >
            Back to Home
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-light dark:bg-surface-dark flex items-center justify-center text-xs font-mono text-ink-light-muted dark:text-ink-dark-muted">
      Completing GitHub sign-in...
    </div>
  );
};
