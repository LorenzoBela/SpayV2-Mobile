package com.cerberuzz91141.mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.SharedPreferences
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class NootAiWidgetProvider : AppWidgetProvider() {
    override fun onEnabled(context: Context) = WidgetTickWorker.reconcile(context)
    override fun onDisabled(context: Context) = WidgetTickWorker.reconcile(context)

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        if (LegacyWidgets.renderReplaced(context, appWidgetManager, appWidgetIds)) return
        val prefs: SharedPreferences = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
        val dataStr = prefs.getString("spay_widget_data", "") ?: ""

        for (appWidgetId in appWidgetIds) {
            val views = RemoteViews(context.packageName, R.layout.widget_noot_ai)

            // Setup deep link to Copilot chat screen / App Launch
            val launchPI = WidgetIntents.open(context, appWidgetId, "copilot")
            views.setOnClickPendingIntent(R.id.widget_root, launchPI)
            views.setOnClickPendingIntent(R.id.txt_noot_message, launchPI)
            views.setOnClickPendingIntent(R.id.img_noot_avatar, launchPI)

            if (dataStr.isEmpty()) {
                views.setTextViewText(R.id.txt_noot_message, "Secure & Smart Payments. Tap to chat with Noot AI!")
                views.setViewVisibility(R.id.offline_dot, View.GONE)
            } else {
                try {
                    val root = JSONObject(dataStr)
                    val isLoggedIn = root.optBoolean("isLoggedIn", false)
                    val isOffline = root.optBoolean("isOffline", false)

                    views.setViewVisibility(R.id.offline_dot, if (isOffline) View.VISIBLE else View.GONE)

                    if (!isLoggedIn) {
                        views.setTextViewText(R.id.txt_noot_message, "Please log in to chat with Noot AI.")
                    } else {
                        views.setTextViewText(R.id.txt_noot_message, prompt(root, isOffline))
                    }
                } catch (e: Exception) {
                    views.setTextViewText(R.id.txt_noot_message, "Secure & Smart Payments")
                }
            }

            appWidgetManager.updateAppWidget(appWidgetId, views)
        }
    }

    private fun prompt(root: JSONObject, isOffline: Boolean): String {
        val cycles = root.optJSONArray("billingCycles") ?: return "No active alerts. Have a great day!"
        if (isOffline) return "Offline: Showing cached balances. Check internet connection."

        val dueAt = cycles.optJSONObject(0)?.optLong("targetTimestamp", 0L) ?: 0L
        if (dueAt > 0L && dueAt < System.currentTimeMillis()) {
            return "Overdue Alert! Settle your outstanding bills to avoid score drops."
        }
        if (root.optDouble("availableCredit", 0.0) < root.optDouble("baselineLimit", 0.0) * 0.15) {
            return "Limit Alert: Available credit is low. Manage budgets to stay safe!"
        }
        if (dueAt > 0L) {
            val month = SimpleDateFormat("MMMM yyyy", Locale.US).format(Date(dueAt))
            return "Reminder: Next bill is due in $month. Tap here to pay now!"
        }
        return root.optString("nootPrompt", "").trim().ifEmpty { "All accounts caught up. Have an amazing day!" }
    }
}
