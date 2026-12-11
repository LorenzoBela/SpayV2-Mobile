package com.cerberuzz91141.mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject

class ClientInboxWidgetProvider : AppWidgetProvider() {
    override fun onEnabled(context: Context) = WidgetTickWorker.reconcile(context)
    override fun onDisabled(context: Context) = WidgetTickWorker.reconcile(context)

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        if (LegacyWidgets.renderReplaced(context, appWidgetManager, appWidgetIds)) return
        updateWidget(context, appWidgetManager, appWidgetIds)
    }

    fun updateWidget(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val prefs: SharedPreferences = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
        val dataStr = prefs.getString("spay_widget_data", "") ?: ""

        for (appWidgetId in appWidgetIds) {
            val views = RemoteViews(context.packageName, R.layout.widget_client_inbox)

            val serviceIntent = Intent(context, SpayListWidgetService::class.java).apply {
                putExtra("list_type", "inbox")
                putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
                data = Uri.parse(toUri(Intent.URI_INTENT_SCHEME))
            }
            views.setRemoteAdapter(R.id.widget_list_view, serviceIntent)
            views.setEmptyView(R.id.widget_list_view, R.id.txt_empty_state)

            val launchPI = WidgetIntents.open(context, appWidgetId, "notifications")
            views.setOnClickPendingIntent(R.id.widget_root, launchPI)
            views.setOnClickPendingIntent(R.id.txt_empty_state, launchPI)
            views.setOnClickPendingIntent(R.id.txt_unread_badge, launchPI)

            views.setPendingIntentTemplate(R.id.widget_list_view, WidgetIntents.collection(context, appWidgetId))

            var unreadCount = 0
            var isOffline = false

            if (dataStr.isNotEmpty()) {
                try {
                    val root = JSONObject(dataStr)
                    unreadCount = root.optInt("unreadNotificationsCount", 0)
                    isOffline = root.optBoolean("isOffline", false)
                } catch (e: Exception) {
                    e.printStackTrace()
                }
            }

            views.setTextViewText(R.id.txt_unread_badge, "$unreadCount unread")
            views.setViewVisibility(R.id.offline_dot, if (isOffline) View.VISIBLE else View.GONE)

            appWidgetManager.updateAppWidget(appWidgetId, views)
            appWidgetManager.notifyAppWidgetViewDataChanged(appWidgetId, R.id.widget_list_view)
        }
    }
}
