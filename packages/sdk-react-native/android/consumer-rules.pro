# Keep Ratata React Native bridge, Expo adapter, and pure-Kotlin replay core classes.
-keep class com.ratata.reactnative.** { *; }
-keep class com.ratata.replay.core.** { *; }
-keepclassmembers class com.ratata.reactnative.RatataReplayModule {
    @com.facebook.react.bridge.ReactMethod <methods>;
}
