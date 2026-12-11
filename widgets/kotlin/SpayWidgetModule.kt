package com.cerberuzz91141.mobile

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONObject
import java.security.MessageDigest

class SpayWidgetModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    override fun getName(): String {
        return "SpayWidgetModule"
    }

    @ReactMethod
    fun hashWidgetUserId(userId: String, promise: Promise) {
        promise.resolve(calculateSha256(userId))
    }

    @ReactMethod
    fun setPayload(dataString: String) {
        val version = runCatching { JSONObject(dataString).optInt(WidgetKeys.V) }.getOrNull()
        if (version != WidgetKeys.VERSION) {
            Log.w("SpayWidgetModule", "Unsupported widget payload version")
            clear()
            return
        }
        updateWidgetData(dataString)
    }

    @ReactMethod
    fun updateWidgetError(errorJson: String) {
        val prefs = reactApplicationContext.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
        val cached = JSONObject(prefs.getString("spay_widget_data", "{}") ?: "{}")
        val error = JSONObject(errorJson)
        cached.put(WidgetKeys.ERROR, error)
        cached.put("isOffline", error.optString(WidgetKeys.CODE) == WidgetValues.OFFLINE)
        updateWidgetData(cached.toString())
    }

    @ReactMethod
    fun requestRefresh() = WidgetRefreshWorker.enqueue(reactApplicationContext)

    @ReactMethod
    fun updateWidgetData(dataString: String) {
        val context = reactApplicationContext
        val prefs: SharedPreferences = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)

        // SHA-256 payload diffing to prevent redundant Binder IPC redraws & conserve battery
        val currentHash = prefs.getString("spay_payload_sha256", "") ?: ""
        val newHash = calculateSha256(dataString)

        if (currentHash == newHash && newHash.isNotEmpty()) {
            WidgetTickWorker.reconcile(context)
            return
        }

        prefs.edit()
            .putString("spay_widget_data", dataString)
            .putString("spay_payload_sha256", newHash)
            .commit()

        WidgetTickWorker.reconcile(context)
        updateAll(context)
    }

    @ReactMethod
    fun clear() {
        val context = reactApplicationContext
        val prefs = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
        // Wipe first: a WorkManager failure must never leave signed-out data on the home screen.
        val hadData = prefs.all.isNotEmpty()
        if (hadData && !prefs.edit().clear().commit()) {
            Log.w("SpayWidgetModule", "Could not persist widget data removal")
        }
        runCatching { WidgetTickWorker.cancel(context) }
        runCatching { WidgetRefreshWorker.cancel(context) }
        if (hadData) updateAll(context)
    }

    companion object {
        private val PROVIDERS: Array<Class<out AppWidgetProvider>> = arrayOf(
            ClientCountdownWidgetProvider::class.java,
            CreditLimitWidgetProvider::class.java,
            NootAiWidgetProvider::class.java,
            ClientTransactionsWidgetProvider::class.java,
            ClientHealthWidgetProvider::class.java,
            ClientUpcomingWidgetProvider::class.java,
            ClientInboxWidgetProvider::class.java,
            AdminCountdownWidgetProvider::class.java,
            AdminExposureWidgetProvider::class.java,
            AdminRemindersWidgetProvider::class.java,
            AdminStatsWidgetProvider::class.java,
            AdminAuditWidgetProvider::class.java
        )

        internal fun hasPlacedWidgets(context: Context): Boolean {
            val manager = AppWidgetManager.getInstance(context)
            return PROVIDERS.any { manager.getAppWidgetIds(ComponentName(context, it)).isNotEmpty() }
        }

        internal fun updateAll(context: Context) {
            val appWidgetManager = AppWidgetManager.getInstance(context)
            var updatedWidgets = 0
            for (providerClass in PROVIDERS) {
                val ids = appWidgetManager.getAppWidgetIds(ComponentName(context, providerClass))
                if (ids.isEmpty()) continue
                try {
                    val providerInstance = providerClass.getDeclaredConstructor().newInstance()
                    providerInstance.onUpdate(context, appWidgetManager, ids)
                    updatedWidgets += ids.size
                } catch (e: Exception) {
                    e.printStackTrace()
                }
            }
            if (BuildConfig.DEBUG) {
                Log.d("SpayWidgetModule", "Rendered $updatedWidgets widget instances")
            }
        }
    }

    private fun calculateSha256(input: String): String {
        return try {
            val md = MessageDigest.getInstance("SHA-256")
            val digest = md.digest(input.toByteArray())
            digest.joinToString("") { "%02x".format(it) }
        } catch (e: Exception) {
            ""
        }
    }
}
