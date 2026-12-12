pragma ComponentBehavior: Bound

// PanelWindow is creatable at runtime despite the Quickshell 0.3.0 qmltypes annotation.
// Mpris.players exposes values at runtime, but UntypedObjectModel omits it from qmltypes.
// qmllint disable uncreatable-type missing-property

import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Services.Mpris
import Quickshell.Wayland

Scope {
    id: root

    required property var modelData

    property bool paletteOpen: false
    property bool cursorVisible: true
    property string machineCommand: ""
    property string musicFileName: "nothing playing"
    readonly property string hostName: String(Quickshell.env("HOSTNAME") || "nemesis").split(".")[0]
    readonly property var musicPlayer: Mpris.players.values.find(player => player.dbusName === "org.mpris.MediaPlayer2.mpd") ?? null
    readonly property var paletteCommands: [
        {
            label: "new ghostty window",
            command: ["ghostty"]
        },
        {
            label: "new firefox window",
            command: ["@firefox@", "--new-window", "about:blank"]
        },
        {
            label: `rmpc -> ${root.musicFileName}`,
            command: ["open-music-library"]
        },
        {
            label: "typing room",
            command: ["open-typing-room"]
        },
        {
            label: "reboot to windows 11",
            command: ["@rebootToWindows@"],
            destructive: true
        }
    ]
    readonly property string longestPaletteLabel: {
        let longest = "";
        for (const entry of root.paletteCommands) {
            if (entry.label.length > longest.length)
                longest = entry.label;
        }
        return longest;
    }

    function setPaletteOpen(open) {
        paletteOpen = open;
    }

    function runPaletteCommand(entry) {
        root.machineCommand = entry.label;
        root.setPaletteOpen(false);
        if (!entry.destructive)
            commandResetTimer.restart();
        const command = entry.command;
        Qt.callLater(() => Quickshell.execDetached(command));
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

        command: ["@mpc@", "--format", "%file%", "current"]
        running: true
        stdout: StdioCollector {
            onStreamFinished: root.updateMusicFileName(text)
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
            if (!cursorMouse.containsMouse && !commandPalette.hovered)
                root.setPaletteOpen(false);
        }
    }

    // This fixed-height surface owns the background and workspace reservation.
    // Interactive chrome and popups use separate overlay surfaces so opening a
    // menu cannot change the usable height of application windows.
    PanelWindow {
        screen: root.modelData
        implicitHeight: 25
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
        color: "transparent"
        exclusionMode: ExclusionMode.Ignore
        focusable: false
        mask: Region {
            Region {
                item: currentTime
            }
            Region {
                item: machinePromptHost
            }
            Region {
                item: machineCommandText
            }
            Region {
                item: commandCursor
            }
        }
        WlrLayershell.layer: WlrLayer.Overlay
        WlrLayershell.namespace: "nemesis-shell-chrome"

        anchors {
            top: true
            left: true
            right: true
        }

        Text {
            id: currentTime

            anchors.centerIn: parent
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
                color: root.paletteOpen ? "#b89254" : cursorMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                opacity: root.cursorVisible ? 1 : 0
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
                font.weight: Font.Normal

                MouseArea {
                    id: cursorMouse

                    anchors {
                        verticalCenter: parent.verticalCenter
                        horizontalCenter: parent.horizontalCenter
                    }
                    width: parent.width + 16
                    height: chromeWindow.height
                    acceptedButtons: Qt.NoButton
                    hoverEnabled: true
                    onEntered: {
                        paletteCloseTimer.stop();
                        root.setPaletteOpen(true);
                    }
                    onExited: paletteCloseTimer.restart()
                }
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
                else if (!cursorMouse.containsMouse)
                    paletteCloseTimer.restart();
            }

            Item {
                id: paletteArea

                anchors.fill: parent
                visible: root.paletteOpen

                Rectangle {
                    anchors.fill: parent
                    color: "#59000000"
                }

                HoverHandler {
                    id: paletteHover
                }

                Column {
                    id: commandEntries

                    x: 0
                    y: 2

                    Repeater {
                        model: root.paletteCommands

                        delegate: Item {
                            required property var modelData

                            width: commandPalette.entryWidth
                            height: 15

                            Text {
                                anchors {
                                    verticalCenter: parent.verticalCenter
                                    left: parent.left
                                    leftMargin: 12
                                }
                                text: parent.modelData.label
                                color: commandMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                                font.family: "Cozette1x"
                                renderType: Text.NativeRendering
                                font.pixelSize: 12
                                font.weight: Font.Normal
                            }

                            MouseArea {
                                id: commandMouse

                                anchors.fill: parent
                                hoverEnabled: true
                                cursorShape: Qt.PointingHandCursor
                                onClicked: root.runPaletteCommand(parent.modelData)
                            }
                        }
                    }
                }
            }
        }
    }
}
