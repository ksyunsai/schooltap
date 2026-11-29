# SchoolTap guardian notifications for Android

The `kr.schooltap.parent` app posts ride alerts on its own high-importance Android channel, `schooltap_rides`. Open **스쿨탭 알림 테스트 / Test SchoolTap notification**, grant notification permission, then open the notification shade. Tapping the notice opens its detail inside SchoolTap. The preview generates this sample on the phone. With no Firebase Android configuration it cannot enroll a phone or receive remote messages.

## Build

Use JDK 17, Android SDK 36 and Build Tools 36.0.0. From `mobile/guardian` run `./gradlew :app:assembleDebug` or `gradlew.bat :app:assembleDebug`. The guardian Android workflow verifies the package and signature, uploads an APK, then runs the local notification test on an emulator. The debug artifact is for staff testing. Sign builds with a stable owner-managed key for upgrades on family devices.

## Connect a pilot school

1. Register the Android app `kr.schooltap.parent` in the school's Firebase project and enable Cloud Messaging. Place its Android client configuration at `mobile/guardian/app/google-services.json` (ignored by git) or in the workflow variable `GUARDIAN_FIREBASE_ANDROID_JSON`. Rebuild. Store the Firebase service account with permission to send FCM messages **only** as the Supabase Edge secret `SCHOOLTAP_FCM_SERVICE_ACCOUNT_JSON`. Configure a random server-only `SCHOOLTAP_GUARDIAN_DISPATCH_SECRET` (at least 32 characters).
2. In the school's Supabase project, apply the one-time `supabase/guardian-push.sql` and `supabase/guardian-reader.sql` scripts. Deploy `guardian-device` and `guardian-reader-tap` with gateway JWT verification disabled for those two functions, which validate their own enrollment and device capabilities. Keep gateway JWT verification **enabled** for `guardian-ride-dispatch`. Deploy the staged reader page and its `guardian-reader.js` together.
3. Using a trusted school administrator context, issue each approved guardian a private, single-use 24-hour pairing code using `schooltap_guardian_issue_code(school_id, student_id)`. The native app accepts this code. Each additional child needs a separate code. Issue the vehicle operator a scoped credential with `schooltap_issue_reader_push_code(school_id, vehicle_id)`. Enter it on the reader screen for the current session. Keep it out of public links.
4. Verify with a synthetic student and staff phone. Send a physical boarding tap and then a later alighting tap. With the guardian app in the background, verify the OS labels both notifications SchoolTap. Verify duplicate scans and an unlinked phone yield no new native notice. Popup, sound, vibration and lock-screen content depend on the phone's settings.

This staged handoff handles physical boarding and alighting after the vehicle saves a ride. The existing browser push path continues independently. The native pilot does not import Chrome subscriptions or display the web roster, stamp sheets or the child's name. Resolve the web pilot's existing roster exposure and server-side access rules before distributing that flow to real families.
