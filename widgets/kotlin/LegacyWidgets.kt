package com.cerberuzz91141.mobile

import android.appwidget.AppWidgetManager
import android.content.Context
import android.widget.RemoteViews

/** W3.9: once R.bool.widget_legacy_retired is true, every old widget shows the Replaced card. */
internal object LegacyWidgets {
    fun renderReplaced(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray): Boolean {
        if (!context.resources.getBoolean(R.bool.widget_legacy_retired)) return false
        for (appWidgetId in appWidgetIds) {
            val views = RemoteViews(context.packageName, R.layout.widget_replaced)
            views.setOnClickPendingIntent(R.id.widget_root, WidgetIntents.open(context, appWidgetId, "dashboard"))
            manager.updateAppWidget(appWidgetId, views)
        }
        return true
    }
}
