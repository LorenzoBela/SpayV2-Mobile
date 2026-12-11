package com.cerberuzz91141.mobile

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri

internal object WidgetIntents {
    fun open(context: Context, appWidgetId: Int, path: String): PendingIntent = PendingIntent.getActivity(
        context, appWidgetId * 10, activity(context).setData(uri(path)),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    fun collection(context: Context, appWidgetId: Int): PendingIntent = PendingIntent.getActivity(
        context, appWidgetId * 10 + 1, activity(context),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
    )

    fun row(path: String): Intent = Intent().setData(uri(path))

    private fun activity(context: Context) = Intent(context, MainActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }

    private fun uri(path: String): Uri = Uri.parse("spay://$path")
}
