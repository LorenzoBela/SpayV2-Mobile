package com.cerberuzz91141.mobile

import android.app.KeyguardManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.SystemClock
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class ClientCountdownWidgetProvider : AppWidgetProvider() {
    override fun onEnabled(context: Context) = WidgetTickWorker.reconcile(context)
    override fun onDisabled(context: Context) = WidgetTickWorker.reconcile(context)

    companion object {
        const val ACTION_NEXT_MONTH = "com.cerberuzz91141.mobile.ACTION_NEXT_MONTH"
        const val ACTION_PREV_MONTH = "com.cerberuzz91141.mobile.ACTION_PREV_MONTH"
    }

    private fun monthKey(appWidgetId: Int) = "client_selected_month_index_$appWidgetId"

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        val action = intent.action
        if (action == ACTION_NEXT_MONTH || action == ACTION_PREV_MONTH) {
            val appWidgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
            val appWidgetManager = AppWidgetManager.getInstance(context)
            val provider = ComponentName(context, javaClass)
            if (appWidgetId !in appWidgetManager.getAppWidgetIds(provider)) return
            val prefs = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
            val dataStr = prefs.getString("spay_widget_data", "") ?: ""
            
            var maxIndex = 0
            if (dataStr.isNotEmpty()) {
                try {
                    val root = JSONObject(dataStr)
                    val cycles = root.optJSONArray("billingCycles")
                    if (cycles != null) {
                        maxIndex = cycles.length() - 1
                    }
                } catch (e: Exception) {
                    e.printStackTrace()
                }
            }

            val key = monthKey(appWidgetId)
            val current = prefs.getInt(key, 0).coerceIn(0, maxIndex.coerceAtLeast(0))
            val step = if (action == ACTION_NEXT_MONTH) 1 else -1
            val selected = (current + step).coerceIn(0, maxIndex.coerceAtLeast(0))
            prefs.edit().putInt(key, selected).apply()
            onUpdate(context, appWidgetManager, intArrayOf(appWidgetId))
        }
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        val editor = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE).edit()
        appWidgetIds.forEach { editor.remove(monthKey(it)) }
        editor.apply()
    }

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        if (LegacyWidgets.renderReplaced(context, appWidgetManager, appWidgetIds)) return
        updateWidget(context, appWidgetManager, appWidgetIds)
    }

    fun updateWidget(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val prefs: SharedPreferences = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
        val dataStr = prefs.getString("spay_widget_data", "") ?: ""
        
        val keyguardManager = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val isLocked = keyguardManager?.isKeyguardLocked ?: false

        for (appWidgetId in appWidgetIds) {
            val selectedMonthIndex = prefs.getInt(monthKey(appWidgetId), 0)
            val views = RemoteViews(context.packageName, R.layout.widget_client_countdown)

            // Setup Navigation Intent Broadcasts
            val prevIntent = Intent(context, ClientCountdownWidgetProvider::class.java).apply {
                action = ACTION_PREV_MONTH
                putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
            }
            val nextIntent = Intent(context, ClientCountdownWidgetProvider::class.java).apply {
                action = ACTION_NEXT_MONTH
                putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
            }
            
            val prevPI = PendingIntent.getBroadcast(
                context, appWidgetId * 10 + 2, prevIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val nextPI = PendingIntent.getBroadcast(
                context, appWidgetId * 10 + 3, nextIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            
            views.setOnClickPendingIntent(R.id.btn_prev_month, prevPI)
            views.setOnClickPendingIntent(R.id.btn_next_month, nextPI)

            // Deep Link intent for "Pay Now" / App Launch
            val launchPI = WidgetIntents.open(context, appWidgetId, "payments")
            views.setOnClickPendingIntent(R.id.widget_root, launchPI)
            views.setOnClickPendingIntent(R.id.btn_pay_now, launchPI)
            views.setOnClickPendingIntent(R.id.txt_clock_status, launchPI)
            views.setOnClickPendingIntent(R.id.txt_amount_due, launchPI)

            if (dataStr.isEmpty()) {
                renderEmptyState(views, isLocked, launchPI)
            } else {
                try {
                    val root = JSONObject(dataStr)
                    val isLoggedIn = root.optBoolean("isLoggedIn", false)
                    val isOffline = root.optBoolean("isOffline", false)
                    
                    views.setViewVisibility(R.id.offline_dot, if (isOffline) View.VISIBLE else View.GONE)

                    if (!isLoggedIn) {
                        renderLoggedOutState(views, launchPI)
                    } else {
                        val cycles = root.optJSONArray("billingCycles")
                        if (cycles == null || cycles.length() == 0) {
                            renderAllCaughtUp(views, launchPI)
                        } else {
                            val idx = selectedMonthIndex.coerceIn(0, cycles.length() - 1)
                            val cycle = cycles.getJSONObject(idx)

                            val amountDue = cycle.optDouble("amountDue", 0.0)
                            val targetTimestamp = cycle.optLong("targetTimestamp", 0L)
                            val monthName = if (targetTimestamp > 0L) {
                                SimpleDateFormat("MMMM yyyy", Locale.US).format(Date(targetTimestamp))
                            } else {
                                cycle.optString("monthName", "Billing Cycle")
                            }

                            var days = 0
                            var hours = 0
                            var minutes = 0
                            var seconds = 0
                            var isOverdue = cycle.optBoolean("isOverdue", false)

                            val now = System.currentTimeMillis()
                            if (targetTimestamp > 0L) {
                                val diffMs = targetTimestamp - now
                                if (diffMs > 0) {
                                    days = (diffMs / (1000 * 60 * 60 * 24)).toInt()
                                    hours = ((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)).toInt()
                                    minutes = ((diffMs % (1000 * 60 * 60)) / (1000 * 60)).toInt()
                                    seconds = ((diffMs % (1000 * 60)) / 1000).toInt()
                                    isOverdue = false

                                    // Hardware Zero-CPU Chronometer Hand-off to Android SystemUI
                                    val baseTime = SystemClock.elapsedRealtime() + diffMs
                                    views.setChronometer(R.id.chronometer, baseTime, null, true)
                                    views.setViewVisibility(R.id.chronometer, View.VISIBLE)
                                } else {
                                    isOverdue = true
                                    views.setViewVisibility(R.id.chronometer, View.GONE)
                                }
                            } else {
                                days = cycle.optInt("days", 0)
                                hours = cycle.optInt("hours", 0)
                                minutes = cycle.optInt("minutes", 0)
                                seconds = cycle.optInt("seconds", 0)
                                views.setViewVisibility(R.id.chronometer, View.GONE)
                            }

                            val items = cycle.optJSONArray("items")

                            views.setTextViewText(R.id.txt_billing_cycle, monthName)
                            views.setTextViewText(R.id.txt_days, String.format(Locale.US, "%02d", days))
                            views.setTextViewText(R.id.txt_hours, String.format(Locale.US, "%02d", hours))
                            views.setTextViewText(R.id.txt_minutes, String.format(Locale.US, "%02d", minutes))
                            views.setTextViewText(R.id.txt_seconds, String.format(Locale.US, "%02d", seconds))

                            if (isOverdue) {
                                views.setTextViewText(R.id.txt_clock_status, "YOUR BILL IS OVERDUE")
                                views.setTextColor(R.id.txt_clock_status, 0xFFEF4444.toInt())
                            } else {
                                views.setTextViewText(R.id.txt_clock_status, "Time Remaining to Settle Your Bill")
                                views.setTextColor(R.id.txt_clock_status, 0xFFEE4D2D.toInt())
                            }

                            if (isLocked) {
                                views.setTextViewText(R.id.txt_amount_due, "₱*****")
                            } else {
                                views.setTextViewText(R.id.txt_amount_due, String.format(Locale.US, "₱%,.2f", amountDue))
                            }

                            views.setViewVisibility(R.id.breakdown_container, View.VISIBLE)
                            views.setViewVisibility(R.id.breakdown_row_1, View.GONE)
                            views.setViewVisibility(R.id.breakdown_row_2, View.GONE)
                            views.setViewVisibility(R.id.breakdown_row_3, View.GONE)

                            if (items != null) {
                                val count = items.length()
                                if (count > 0) {
                                    views.setViewVisibility(R.id.breakdown_row_1, View.VISIBLE)
                                    val item1 = items.getJSONObject(0)
                                    views.setTextViewText(R.id.txt_row_1_desc, item1.optString("desc"))
                                    val row1Val = if (isLocked) "₱*****" else String.format(Locale.US, "₱%,.2f", item1.optDouble("amount"))
                                    views.setTextViewText(R.id.txt_row_1_val, row1Val)
                                }
                                if (count > 1) {
                                    views.setViewVisibility(R.id.breakdown_row_2, View.VISIBLE)
                                    val item2 = items.getJSONObject(1)
                                    views.setTextViewText(R.id.txt_row_2_desc, item2.optString("desc"))
                                    val row2Val = if (isLocked) "₱*****" else String.format(Locale.US, "₱%,.2f", item2.optDouble("amount"))
                                    views.setTextViewText(R.id.txt_row_2_val, row2Val)
                                }
                                if (count > 2) {
                                    views.setViewVisibility(R.id.breakdown_row_3, View.VISIBLE)
                                    val item3 = items.getJSONObject(2)
                                    views.setTextViewText(R.id.txt_row_3_desc, item3.optString("desc"))
                                    val row3Val = if (isLocked) "₱*****" else String.format(Locale.US, "₱%,.2f", item3.optDouble("amount"))
                                    views.setTextViewText(R.id.txt_row_3_val, row3Val)
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    renderEmptyState(views, isLocked, launchPI)
                }
            }

            appWidgetManager.updateAppWidget(appWidgetId, views)
        }
    }

    private fun renderEmptyState(views: RemoteViews, isLocked: Boolean, launchPI: PendingIntent) {
        views.setTextViewText(R.id.txt_billing_cycle, "S-Pay V2")
        views.setTextViewText(R.id.txt_days, "00")
        views.setTextViewText(R.id.txt_hours, "00")
        views.setTextViewText(R.id.txt_minutes, "00")
        views.setTextViewText(R.id.txt_seconds, "00")
        views.setTextViewText(R.id.txt_clock_status, "Connect to sync your payments")
        views.setTextViewText(R.id.txt_amount_due, if (isLocked) "₱*****" else "₱0.00")
        views.setViewVisibility(R.id.breakdown_container, View.GONE)
        views.setViewVisibility(R.id.chronometer, View.GONE)
        views.setOnClickPendingIntent(R.id.widget_root, launchPI)
        views.setOnClickPendingIntent(R.id.txt_clock_status, launchPI)
        views.setOnClickPendingIntent(R.id.btn_pay_now, launchPI)
    }

    private fun renderLoggedOutState(views: RemoteViews, launchPI: PendingIntent) {
        views.setTextViewText(R.id.txt_billing_cycle, "Logged Out")
        views.setTextViewText(R.id.txt_days, "--")
        views.setTextViewText(R.id.txt_hours, "--")
        views.setTextViewText(R.id.txt_minutes, "--")
        views.setTextViewText(R.id.txt_seconds, "--")
        views.setTextViewText(R.id.txt_clock_status, "Please log in to S-Pay V2 App")
        views.setTextViewText(R.id.txt_amount_due, "₱*****")
        views.setViewVisibility(R.id.breakdown_container, View.GONE)
        views.setViewVisibility(R.id.chronometer, View.GONE)
        views.setOnClickPendingIntent(R.id.widget_root, launchPI)
        views.setOnClickPendingIntent(R.id.btn_pay_now, launchPI)
        views.setOnClickPendingIntent(R.id.txt_clock_status, launchPI)
    }

    private fun renderAllCaughtUp(views: RemoteViews, launchPI: PendingIntent) {
        views.setTextViewText(R.id.txt_billing_cycle, "S-Pay Active")
        views.setTextViewText(R.id.txt_days, "00")
        views.setTextViewText(R.id.txt_hours, "00")
        views.setTextViewText(R.id.txt_minutes, "00")
        views.setTextViewText(R.id.txt_seconds, "00")
        views.setTextViewText(R.id.txt_clock_status, "All Accounts Caught Up")
        views.setTextViewText(R.id.txt_amount_due, "₱0.00")
        views.setViewVisibility(R.id.breakdown_container, View.GONE)
        views.setViewVisibility(R.id.chronometer, View.GONE)
        views.setOnClickPendingIntent(R.id.widget_root, launchPI)
        views.setOnClickPendingIntent(R.id.btn_pay_now, launchPI)
        views.setOnClickPendingIntent(R.id.txt_clock_status, launchPI)
    }
}
