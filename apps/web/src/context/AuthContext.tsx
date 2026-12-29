import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { api } from '../lib/api';

export interface User {
  id: string;
  githubId: number;
  githubUsername: string;
  displayName?: string;
  avatarUrl?: string;
  email?: string;
}

export interface Org {
  id: string;
  name: string;
  role: 'OWNER' | 'MEMBER';
  staleThresholdHours: number;
}

interface AuthContextType {
  user: User | null;
  organizations: Org[];
  currentOrg: Org | null;
  setCurrentOrg: (org: Org) => void;
  isLoading: boolean;
  authError: string | null;
  clearAuthError: () => void;
  loginWithGitHub: (options?: { privateRepos?: boolean }) => Promise<void>;
  logout: () => Promise<void>;
  refetchUser: () => Promise<User | null>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [organizations, setOrganizations] = useState<Org[]>([]);
  const [currentOrg, setCurrentOrg] = useState<Org | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const fetchUserData = useCallback(async (): Promise<User | null> => {
    try {
      const res = await api.get('/auth/me');
      const fetchedUser: User = res.data.user;
      const fetchedOrgs: Org[] = res.data.organizations || [];

      setUser(fetchedUser);
      setOrganizations(fetchedOrgs);
      setAuthError(null);

      if (fetchedOrgs.length > 0) {
        const savedOrgId = sessionStorage.getItem('reviewrelay_current_org_id');
        const matched = fetchedOrgs.find((o) => o.id === savedOrgId);
        const selected = matched || fetchedOrgs[0];
        setCurrentOrg(selected);
        sessionStorage.setItem('reviewrelay_current_org_id', selected.id);
      } else {
        setCurrentOrg(null);
      }
      return fetchedUser;
    } catch {
      setUser(null);
      setOrganizations([]);
      setCurrentOrg(null);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchUserData();
  }, [fetchUserData]);

  const selectOrg = (org: Org) => {
    setCurrentOrg(org);
    sessionStorage.setItem('reviewrelay_current_org_id', org.id);
  };

  const loginWithGitHub = async (options?: { privateRepos?: boolean }) => {
    setAuthError(null);
    try {
      const query = options?.privateRepos ? '?privateRepos=true' : '';
      const res = await api.get(`/auth/github${query}`);
      if (res.data.url) {
        window.location.href = res.data.url;
      }
    } catch (err: any) {
      const msg =
        err.response?.data?.error ||
        'GitHub OAuth is not configured yet. Set your GitHub OAuth app credentials in the environment.';
      setAuthError(msg);
    }
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout', {});
    } catch {
      // Always clear local state even if network call fails
    } finally {
      sessionStorage.removeItem('reviewrelay_current_org_id');
      setUser(null);
      setOrganizations([]);
      setCurrentOrg(null);
      window.location.href = '/';
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        organizations,
        currentOrg,
        setCurrentOrg: selectOrg,
        isLoading,
        authError,
        clearAuthError: () => setAuthError(null),
        loginWithGitHub,
        logout,
        refetchUser: fetchUserData,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
