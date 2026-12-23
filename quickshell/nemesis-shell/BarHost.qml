pragma ComponentBehavior: Bound

// PanelWindow is creatable at runtime despite the Quickshell 0.3.0 qmltypes annotation.
// Mpris.players exposes values at runtime, but UntypedObjectModel omits it from qmltypes.
// qmllint disable uncreatable-type missing-property

import QtQuick
import Quickshell
import Quickshell.Bluetooth
import Quickshell.Hyprland
import Quickshell.Io
import Quickshell.Services.Mpris
import Quickshell.Services.Pipewire
import Quickshell.Wayland

Scope {
    id: root

    required property var modelData

    property bool paletteOpen: false
    property bool cursorVisible: true
    property string machineCommand: ""
    property string monitorPreset: "unknown"
    property string musicFileName: "nothing playing"
    property string typingMinutes: "0"
    readonly property string hostName: String(Quickshell.env("HOSTNAME") || "local").split(".")[0]
    readonly property var hyprlandMonitor: Hyprland.monitorFor(root.modelData)
    readonly property bool fullscreen: root.hyprlandMonitor?.activeWorkspace?.hasFullscreen ?? false
    readonly property var paletteActions: "@palette@"
    readonly property var monitorPresets: root.paletteActions.display?.presets ?? []
    readonly property var musicPlayer: root.paletteActions.mpc ? Mpris.players.values.find(player => player.dbusName === "org.mpris.MediaPlayer2.mpd") ?? null : null
    readonly property var paletteCommands: [
        {
            label: "new window:",
            text: "new window: ghostty firefox",
            options: [
                {
                    label: "ghostty",
                    command: ["ghostty"]
                },
                {
                    label: "firefox",
                    command: ["@firefox@", "--new-window", "about:blank"]
                }
            ]
        },
        {
            available: root.monitorPresets.length > 0,
            label: "display:",
            text: `display: [${root.monitorPresets.map(option => option.label).join(" ")}]`,
            options: root.monitorPresets
        },
        {
            available: !!root.paletteActions.openMusicLibrary,
            label: `${root.musicPlayer?.playbackState === MprisPlaybackState.Playing ? "now playing" : "paused"}: ${root.musicFileName}`,
            command: [root.paletteActions.openMusicLibrary],
            togglePlayback: true
        },
        {
            label: `typing room: ${root.typingMinutes} mins today`,
            command: ["open-typing-room"]
        },
        {
            available: !!root.paletteActions.rebootToWindows,
            label: "reboot to: windows 11",
            command: [root.paletteActions.rebootToWindows],
            destructive: true
        }
    ].filter(entry => entry.available !== false)
    readonly property string longestPaletteLabel: {
        let longest = "";
        for (const entry of root.paletteCommands) {
            const text = entry.text ?? entry.label;
            if (text.length > longest.length)
                longest = text;
        }
        return longest;
    }

    onFullscreenChanged: {
        if (root.fullscreen)
            root.setPaletteOpen(false);
    }

    function setPaletteOpen(open) {
        paletteOpen = open;
        if (open) {
            if (root.paletteActions.display && !monitorPresetProcess.running) {
                monitorPresetProcess.command = [root.paletteActions.display.command, "get"];
                monitorPresetProcess.running = true;
            }
            if (!typingMinutesProcess.running)
                typingMinutesProcess.running = true;
        }
    }

    function runPaletteCommand(entry) {
        root.machineCommand = entry.label;
        root.setPaletteOpen(false);
        if (!entry.destructive)
            commandResetTimer.restart();
        const command = entry.command;
        Qt.callLater(() => Quickshell.execDetached(command));
    }

    function runPaletteOption(option) {
        if (option.preset === undefined) {
            root.runPaletteCommand(option);
            return;
        }

        root.machineCommand = `display: ${option.label}`;
        root.setPaletteOpen(false);
        commandResetTimer.restart();
        monitorPresetProcess.command = [root.paletteActions.display.command, option.preset];
        monitorPresetProcess.running = true;
    }

    function updateMusicFileName(value) {
        const path = String(value).trim();
        const segments = path.split("/");
        root.musicFileName = segments[segments.length - 1] || "nothing playing";
    }

    SystemClock {
        id: clock

        precision: SystemClock.Minutes
    }

    Process {
        id: musicFileProcess

        command: root.paletteActions.mpc ? [root.paletteActions.mpc, "--format", "%file%", "current"] : []
        running: !!root.paletteActions.mpc
        stdout: StdioCollector {
            onStreamFinished: root.updateMusicFileName(text)
        }
    }

    Process {
        id: monitorPresetProcess

        stdout: StdioCollector {
            onStreamFinished: {
                const preset = text.trim();
                if (root.monitorPresets.some(option => option.preset === preset))
                    root.monitorPreset = preset;
            }
        }
    }

    Process {
        id: typingMinutesProcess

        command: ["@typingMinutes@"]
        running: true
        stdout: StdioCollector {
            onStreamFinished: root.typingMinutes = text.trim() || "0"
        }
    }

    Connections {
        target: root.musicPlayer

        function onMetadataChanged() {
            musicFileProcess.running = true;
        }
    }

    TextMetrics {
        id: paletteTextMetrics

        text: root.longestPaletteLabel
        font.family: "Cozette1x"
        font.pixelSize: 12
        font.weight: Font.Normal
    }

    Timer {
        interval: 500
        running: root.machineCommand.length === 0
        repeat: true
        onTriggered: root.cursorVisible = !root.cursorVisible
    }

    Timer {
        id: commandResetTimer

        interval: 1000
        onTriggered: {
            root.machineCommand = "";
            root.cursorVisible = true;
        }
    }

    Timer {
        id: paletteCloseTimer

        interval: 180
        onTriggered: {
            if (!paletteTriggerMouse.containsMouse && !commandPalette.hovered)
                root.setPaletteOpen(false);
        }
    }

    // This fixed-height surface owns the background and workspace reservation.
    // Interactive chrome and popups use separate overlay surfaces so opening a
    // menu cannot change the usable height of application windows.
    PanelWindow {
        screen: root.modelData
        implicitHeight: 25
        visible: !root.fullscreen
        color: "#000000"
        exclusiveZone: 25
        focusable: false
        WlrLayershell.layer: WlrLayer.Top
        WlrLayershell.namespace: "nemesis-shell-background"

        anchors {
            top: true
            left: true
            right: true
        }
    }

    PanelWindow {
        id: chromeWindow

        screen: root.modelData
        implicitHeight: 25
        visible: !root.fullscreen
        color: "transparent"
        exclusionMode: ExclusionMode.Ignore
        focusable: false
        mask: Region {
            Region {
                item: paletteTrigger
            }
            Region {
                item: volumeControl
            }
        }
        WlrLayershell.layer: WlrLayer.Overlay
        WlrLayershell.namespace: "nemesis-shell-chrome"

        anchors {
            top: true
            left: true
            right: true
        }

        PwObjectTracker {
            objects: Pipewire.defaultAudioSink ? [Pipewire.defaultAudioSink] : []
        }

        VolumeControl {
            id: volumeControl

            anchors.right: currentTime.left
            anchors.rightMargin: 8
            height: chromeWindow.height
            readonly property var sink: Pipewire.defaultAudioSink
            readonly property var devices: Bluetooth.devices
            audio: sink?.audio ?? null
            headphones: {
                const address = sink?.properties["api.bluez5.address"];
                const device = address ? devices.values.find(d => d.address === address) : null;
                return /headset|headphone|earbud/i.test([device?.icon, sink?.properties["device.form-factor"], sink?.description].join(" "));
            }
            onToggleMixer: mixer.visible = !mixer.visible
            onEnabledChanged: if (!enabled)
                mixer.visible = false
        }

        Timer {
            interval: 450
            running: mixer.visible && !volumeControl.hovered && !mixerHover.hovered
            onTriggered: mixer.visible = false
        }
        PopupWindow {
            id: mixer
            readonly property var nodes: Pipewire.nodes
            parentWindow: chromeWindow
            relativeX: volumeControl.x + volumeControl.width - implicitWidth
            relativeY: volumeControl.height
            implicitWidth: 300
            implicitHeight: outputs.height + 16
            color: "#181818"
            grabFocus: false
            visible: false

            HoverHandler {
                id: mixerHover
            }
            Column {
                id: outputs
                x: 12
                y: 8
                width: mixer.width - 24
                Repeater {
                    model: mixer.nodes.values.filter(node => node.isSink && !node.isStream && node.audio)
                    delegate: Item {
                        id: output
                        required property var modelData
                        readonly property var audio: modelData.audio
                        readonly property bool selected: Pipewire.defaultAudioSink === modelData
                        width: outputs.width
                        height: 48
                        PwObjectTracker {
                            objects: [output.modelData]
                        }
                        // Accept scrolling over the whole output, not just the thin track.
                        WheelHandler {
                            target: null
                            acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
                            onWheel: event => {
                                const step = event.pixelDelta.y ? event.pixelDelta.y / 40 : event.angleDelta.y / 120;
                                if (step)
                                    output.audio.volume = Math.max(0, Math.min(1, output.audio.volume + step * 0.05));
                            }
                        }
                        Text {
                            width: parent.width - 60
                            height: 24
                            verticalAlignment: Text.AlignVCenter
                            elide: Text.ElideRight
                            font.family: "Cozette1x"
                            font.pixelSize: 12
                            color: output.selected || choose.containsMouse ? "#d2ad68" : "#d8d4ca"
                            text: (output.selected ? "◆ " : "◇ ") + output.modelData.description
                            MouseArea {
                                id: choose
                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: Pipewire.preferredDefaultAudioSink = output.modelData
                            }
                        }
                        Text {
                            anchors.right: parent.right
                            height: 24
                            verticalAlignment: Text.AlignVCenter
                            font.family: "Cozette1x"
                            font.pixelSize: 12
                            color: "#d8d4ca"
                            text: (output.audio.muted ? "× " : "") + Math.round(output.audio.volume * 100) + "%"
                            MouseArea {
                                anchors.fill: parent
                                cursorShape: Qt.PointingHandCursor
                                onClicked: output.audio.muted = !output.audio.muted
                            }
                        }
                        MouseArea {
                            id: slider
                            y: 24
                            width: parent.width
                            height: 20
                            cursorShape: Qt.PointingHandCursor
                            onPressed: mouse => output.audio.volume = Math.max(0, Math.min(1, mouse.x / width))
                            onPositionChanged: mouse => {
                                if (pressed)
                                    output.audio.volume = Math.max(0, Math.min(1, mouse.x / width));
                            }
                            Rectangle {
                                anchors.verticalCenter: parent.verticalCenter
                                width: parent.width
                                height: 6
                                color: "#404040"
                                Rectangle {
                                    width: parent.width * Math.min(1, output.audio.volume)
                                    height: parent.height
                                    color: output.audio.muted ? "#888888" : "#d2ad68"
                                }
                            }
                        }
                    }
                }
            }
        }

        Text {
            id: currentTime

            anchors {
                verticalCenter: parent.verticalCenter
                right: parent.right
                rightMargin: 8
            }
            text: Qt.formatDateTime(clock.date, "HH:mm")
            color: "#d8d4ca"
            font.family: "Cozette1x"
            renderType: Text.NativeRendering
            font.pixelSize: 12
            font.weight: Font.Normal
        }

        Row {
            id: machinePrompt

            anchors {
                verticalCenter: parent.verticalCenter
                left: parent.left
                leftMargin: 8
            }

            Text {
                id: machinePromptHost

                text: `${root.hostName}> `
                color: "#d8d4ca"
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal
            }

            Text {
                id: machineCommandText

                visible: root.machineCommand.length > 0
                text: root.machineCommand
                color: "#b89254"
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal
            }

            Text {
                id: commandCursor

                visible: root.machineCommand.length === 0
                text: "_"
                color: root.paletteOpen ? "#b89254" : paletteTriggerMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                opacity: root.cursorVisible ? 1 : 0
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal
            }
        }

        // Keep the hover target on the command line while matching the palette's reach.
        Item {
            id: paletteTrigger

            x: machinePrompt.x
            width: machinePromptHost.width + commandPalette.entryWidth - 12
            height: chromeWindow.height

            MouseArea {
                id: paletteTriggerMouse

                anchors.fill: parent
                acceptedButtons: Qt.NoButton
                hoverEnabled: true
                onEntered: {
                    paletteCloseTimer.stop();
                    root.setPaletteOpen(true);
                }
                onExited: paletteCloseTimer.restart()
            }
        }

        PopupWindow {
            id: commandPalette

            readonly property bool hovered: paletteHover.hovered
            readonly property real entryWidth: paletteTextMetrics.advanceWidth + 24

            implicitWidth: entryWidth
            implicitHeight: commandEntries.height + 4
            color: "transparent"
            grabFocus: false
            mask: Region {
                item: root.paletteOpen ? paletteArea : null
            }
            parentWindow: chromeWindow
            relativeX: machinePrompt.x + commandCursor.x - 12
            relativeY: chromeWindow.height
            visible: true
            onHoveredChanged: {
                if (hovered)
                    paletteCloseTimer.stop();
                else if (!paletteTriggerMouse.containsMouse)
                    paletteCloseTimer.restart();
            }

            Item {
                id: paletteArea

                anchors.fill: parent
                visible: root.paletteOpen

                Rectangle {
                    anchors.fill: parent
                    color: "#80000000"
                }

                HoverHandler {
                    id: paletteHover
                }

                Column {
                    id: commandEntries

                    x: 0
                    y: 2

                    Repeater {
                        // Replacing the model during a press destroys the MouseArea before release.
                        model: root.paletteCommands.length

                        delegate: Item {
                            id: commandRow

                            required property int index
                            readonly property var entry: root.paletteCommands[index]

                            width: commandPalette.entryWidth
                            height: 15

                            Text {
                                anchors {
                                    verticalCenter: parent.verticalCenter
                                    left: parent.left
                                    leftMargin: 12
                                }
                                visible: commandRow.entry.options === undefined
                                text: commandRow.entry.label
                                color: commandMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                                font.family: "Cozette1x"
                                renderType: Text.NativeRendering
                                font.pixelSize: 12
                                font.weight: Font.Normal
                            }

                            Row {
                                anchors {
                                    verticalCenter: parent.verticalCenter
                                    left: parent.left
                                    leftMargin: 12
                                }
                                visible: commandRow.entry.options !== undefined
                                spacing: 4

                                Text {
                                    text: commandRow.entry.label
                                    color: "#d8d4ca"
                                    font.family: "Cozette1x"
                                    renderType: Text.NativeRendering
                                    font.pixelSize: 12
                                    font.weight: Font.Normal
                                }

                                Repeater {
                                    model: commandRow.entry.options?.length ?? 0

                                    delegate: Text {
                                        required property int index
                                        readonly property var option: commandRow.entry.options[index]

                                        text: option.preset === root.monitorPreset ? `[${option.label}]` : option.label
                                        color: option.preset === root.monitorPreset ? "#b89254" : optionMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                                        font.family: "Cozette1x"
                                        renderType: Text.NativeRendering
                                        font.pixelSize: 12
                                        font.weight: Font.Normal

                                        MouseArea {
                                            id: optionMouse

                                            anchors {
                                                verticalCenter: parent.verticalCenter
                                                horizontalCenter: parent.horizontalCenter
                                            }
                                            width: parent.width + 4
                                            height: 15
                                            enabled: parent.option.preset === undefined || !monitorPresetProcess.running
                                            hoverEnabled: enabled
                                            cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                                            onClicked: root.runPaletteOption(parent.option)
                                        }
                                    }
                                }
                            }

                            MouseArea {
                                id: commandMouse

                                anchors.fill: parent
                                enabled: commandRow.entry.options === undefined
                                acceptedButtons: commandRow.entry.togglePlayback ? Qt.LeftButton | Qt.MiddleButton : Qt.LeftButton
                                hoverEnabled: enabled
                                cursorShape: Qt.PointingHandCursor
                                onClicked: mouse => {
                                    if (mouse.button === Qt.MiddleButton && commandRow.entry.togglePlayback) {
                                        root.musicPlayer?.togglePlaying();
                                        return;
                                    }
                                    root.runPaletteCommand(commandRow.entry);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
