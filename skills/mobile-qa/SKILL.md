---
name: mobile-qa
description: "Check a mobile app on an Android device or iOS simulator through the mobile MCP server: find the control, act, and screenshot again as evidence. Manual only; needs OMC_MOBILE=1 and omc mobile enable."
disable-model-invocation: true
---

<Purpose>
Run a QA pass over a mobile app screen by screen. Every result is based on a screenshot taken after the action.
</Purpose>

<Use_When>
- The user asks to test, reproduce, or screenshot a flow on a device or simulator.
- `OMC_MOBILE=1 omc mobile enable` has been run and the `mobile` MCP server is connected.
</Use_When>

<Steps>
1. Call `mobile_list_available_devices`. Pick one device: an emulator or simulator by default. If none answers, stop and name the emulator or simulator to start.
2. Call `mobile_take_screenshot` and read the image before acting.
3. Call `mobile_list_elements_on_screen` and find the target control with its coordinates.
4. Perform one action: `mobile_click_on_screen_at_coordinates`, `mobile_double_tap_on_screen`, `mobile_long_press_on_screen_at_coordinates`, `mobile_swipe_on_screen`, `mobile_type_keys`, `mobile_press_button`, `mobile_open_url`, or `mobile_launch_app`.
5. Call `mobile_take_screenshot` again and compare it with the expected result. Use `mobile_save_screenshot` when the report must cite a file.
6. Repeat from step 3 for the next screen.
</Steps>

<Rules>
- Coordinates are device pixels, or 0-1000 when the server was enabled with `--normalized`. Check which space the element list uses before tapping.
- Call `mobile_ui_dump` only when `mobile_list_elements_on_screen` does not list the control you need.
- Use a physical phone only after the user gives separate consent for that phone. A request to test the app is not that consent; without it, use an emulator or simulator.
- Do not install or uninstall apps (`mobile_install_app`, `mobile_uninstall_app`) and do not push or pull files (`mobile_adb_push`, `mobile_adb_pull`) unless the user asks.
- A missing element or a failed tap is a finding. Keep the screenshot and the element list, and stop that path.
</Rules>

<Report>
For each screen: the action, the expected result, the observed result, and the screenshot that shows it.
</Report>
