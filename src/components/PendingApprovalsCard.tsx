import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { Clock, Check, X, ShieldAlert } from 'lucide-react-native';
import { supabase } from '../utils/supabase';
import { PremiumAlert } from '../services/PremiumAlertService';

interface PendingProfile {
  id: string;
  name: string;
  email: string;
  verification_status: string;
  verification_notes?: string | null;
}

export default function PendingApprovalsCard({
  isDarkMode,
  onUpdated,
}: {
  isDarkMode: boolean;
  onUpdated?: () => void;
}) {
  const [items, setItems] = useState<PendingProfile[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadPending = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, name, email, verification_status, verification_notes')
        .neq('role', 'ADMIN')
        .neq('verification_status', 'VERIFIED')
        .order('created_at', { ascending: false });
      if (!error && Array.isArray(data)) {
        setItems(data as PendingProfile[]);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadPending();
  }, [loadPending]);

  if (items.length === 0) return null;

  const handleDecision = async (id: string, status: 'VERIFIED' | 'REJECTED') => {
    setBusyId(id);
    try {
      const { data: authData } = await supabase.auth.getUser();
      const adminId = authData?.user?.id ?? null;
      const { error } = await supabase
        .from('profiles')
        .update({
          verification_status: status,
          verified_at: status === 'VERIFIED' ? new Date().toISOString() : null,
          verified_by: adminId,
        })
        .eq('id', id);

      if (error) {
        PremiumAlert.alert('Error', error.message || 'Failed to update verification status.');
        return;
      }

      setItems((prev) => prev.filter((item) => item.id !== id));
      onUpdated?.();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: isDarkMode ? 'rgba(245, 158, 11, 0.10)' : '#fffbeb',
          borderColor: isDarkMode ? 'rgba(245, 158, 11, 0.35)' : '#fcd34d',
        },
      ]}
    >
      <View style={styles.header}>
        <Clock size={16} color={isDarkMode ? '#fbbf24' : '#d97706'} />
        <Text style={[styles.title, { color: isDarkMode ? '#fef3c7' : '#0f172a' }]}>
          Pending Account Review ({items.length})
        </Text>
      </View>

      {items.map((client) => {
        const isBusy = busyId === client.id;
        const isRejected = client.verification_status === 'REJECTED';
        return (
          <View
            key={client.id}
            style={[
              styles.row,
              {
                backgroundColor: isDarkMode ? '#0f172a' : '#ffffff',
                borderColor: isDarkMode ? '#1e293b' : '#e2e8f0',
              },
            ]}
          >
            <View style={styles.info}>
              <View style={styles.nameRow}>
                <Text
                  style={[styles.name, { color: isDarkMode ? '#f8fafc' : '#0f172a' }]}
                  numberOfLines={1}
                >
                  {client.name || client.email}
                </Text>
                {isRejected && (
                  <View style={styles.rejectedBadge}>
                    <ShieldAlert size={11} color="#e11d48" />
                    <Text style={styles.rejectedText}>Rejected</Text>
                  </View>
                )}
              </View>
              <Text
                style={[styles.email, { color: isDarkMode ? '#94a3b8' : '#64748b' }]}
                numberOfLines={1}
              >
                {client.email}
              </Text>
            </View>

            <View style={styles.actions}>
              <TouchableOpacity
                disabled={isBusy}
                onPress={() => void handleDecision(client.id, 'VERIFIED')}
                style={[styles.approveBtn, isBusy && styles.disabled]}
              >
                {isBusy ? (
                  <ActivityIndicator size="small" color="#ffffff" />
                ) : (
                  <Check size={14} color="#ffffff" />
                )}
                <Text style={styles.approveText}>Approve</Text>
              </TouchableOpacity>

              {!isRejected && (
                <TouchableOpacity
                  disabled={isBusy}
                  onPress={() => void handleDecision(client.id, 'REJECTED')}
                  style={[
                    styles.rejectBtn,
                    {
                      backgroundColor: isDarkMode ? 'rgba(244, 63, 94, 0.12)' : '#fff1f2',
                      borderColor: isDarkMode ? 'rgba(244, 63, 94, 0.35)' : '#fecdd3',
                    },
                    isBusy && styles.disabled,
                  ]}
                >
                  <X size={14} color="#e11d48" />
                </TouchableOpacity>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    marginBottom: 14,
    gap: 10,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: 13,
    fontWeight: '700',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
  },
  info: {
    flex: 1,
    minWidth: 0,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  name: {
    fontSize: 13,
    fontWeight: '700',
    flexShrink: 1,
  },
  email: {
    fontSize: 11,
    marginTop: 2,
  },
  rejectedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: 'rgba(244, 63, 94, 0.12)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  rejectedText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#e11d48',
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  approveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#059669',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  approveText: {
    color: '#ffffff',
    fontSize: 12,
    fontWeight: '700',
  },
  rejectBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    padding: 7,
    borderRadius: 8,
  },
  disabled: {
    opacity: 0.5,
  },
});
