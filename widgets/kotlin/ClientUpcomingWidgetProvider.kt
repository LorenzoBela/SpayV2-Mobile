package com.cerberuzz91141.mobile

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.view.View
import android.text.format.DateFormat
import android.widget.RemoteViews
import org.json.JSONObject
import java.util.Date

class ClientUpcomingWidgetProvider : AppWidgetProvider() {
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
            val views = RemoteViews(context.packageName, R.layout.widget_client_upcoming)

            val serviceIntent = Intent(context, SpayListWidgetService::class.java).apply {
                putExtra("list_type", "upcoming")
                putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
                data = Uri.parse(toUri(Intent.URI_INTENT_SCHEME))
            }
            views.setRemoteAdapter(R.id.widget_list_view, serviceIntent)
            views.setEmptyView(R.id.widget_list_view, R.id.txt_empty_state)

            val launchPI = WidgetIntents.open(context, appWidgetId, "payments")
            views.setOnClickPendingIntent(R.id.widget_root, launchPI)
            views.setOnClickPendingIntent(R.id.txt_empty_state, launchPI)

            val refresh = PendingIntent.getBroadcast(
                context, appWidgetId * 10 + 4, Intent(context, WidgetRefreshReceiver::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_refresh_status, refresh)
            views.setTextViewText(R.id.widget_refresh_status, "Refresh")

            views.setPendingIntentTemplate(R.id.widget_list_view, WidgetIntents.collection(context, appWidgetId))

            if (dataStr.isNotEmpty()) {
                try {
                    val root = JSONObject(dataStr)
                    val isOffline = root.optBoolean("isOffline", false)
                    views.setViewVisibility(R.id.offline_dot, if (isOffline) View.VISIBLE else View.GONE)
                    val ts = root.optLong("ts")
                    val status = when {
                        root.optJSONObject("error") != null -> "Couldn't update · Refresh"
                        ts <= 0 -> "Refresh"
                        else -> {
                            val time = DateFormat.getTimeFormat(context).format(Date(ts))
                            val prefix = if (System.currentTimeMillis() - ts >= 7_200_000L) "Stale · " else ""
                            "${prefix}Updated $time · Refresh"
                        }
                    }
                    views.setTextViewText(R.id.widget_refresh_status, status)
                } catch (e: Exception) {
                    views.setViewVisibility(R.id.offline_dot, View.GONE)
                }
            } else {
                views.setViewVisibility(R.id.offline_dot, View.GONE)
            }

            appWidgetManager.updateAppWidget(appWidgetId, views)
            appWidgetManager.notifyAppWidgetViewDataChanged(appWidgetId, R.id.widget_list_view)
        }
    }
}
