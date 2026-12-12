pragma ComponentBehavior: Bound

// PanelWindow is creatable at runtime despite the Quickshell 0.3.0 qmltypes annotation.
// Mpris.players exposes values at runtime, but UntypedObjectModel omits it from qmltypes.
// qmllint disable uncreatable-type missing-property

import QtQuick
import Quickshell
import Quickshell.Services.Mpris
import Quickshell.Wayland

Scope {
    id: root

    required property var modelData

    property bool paletteOpen: false
    property bool cursorVisible: true
    property string machineCommand: ""
    readonly property string hostName: String(Quickshell.env("HOSTNAME") || "nemesis").split(".")[0]
    readonly property var musicPlayer: Mpris.players.values.find(player => player.dbusName === "org.mpris.MediaPlayer2.mpd") ?? null
    readonly property string musicCommand: root.slugify(root.musicPlayer?.trackTitle || "music")

    function setPaletteOpen(open) {
        paletteOpen = open;
    }

    function slugify(value) {
        const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        return slug.length > 0 ? slug : "music";
    }

    SystemClock {
        id: clock

        precision: SystemClock.Minutes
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
            readonly property real entryWidth: Math.max(musicEntryText.implicitWidth, rebootEntryText.implicitWidth) + 24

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

                    Item {
                        width: commandPalette.entryWidth
                        height: 15

                        Text {
                            id: musicEntryText

                            anchors {
                                verticalCenter: parent.verticalCenter
                                left: parent.left
                                leftMargin: 12
                            }
                            text: root.musicCommand
                            color: musicEntryMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                            font.family: "Cozette1x"
                            renderType: Text.NativeRendering
                            font.pixelSize: 12
                            font.weight: Font.Normal
                        }

                        MouseArea {
                            id: musicEntryMouse

                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                                root.machineCommand = root.musicCommand;
                                root.setPaletteOpen(false);
                                commandResetTimer.restart();
                                Quickshell.execDetached(["open-music-library"]);
                            }
                        }
                    }

                    Item {
                        width: commandPalette.entryWidth
                        height: 15

                        Text {
                            id: rebootEntryText

                            anchors {
                                verticalCenter: parent.verticalCenter
                                left: parent.left
                                leftMargin: 12
                            }
                            text: "reboot into windows 11"
                            color: rebootEntryMouse.containsMouse ? "#d2ad68" : "#d8d4ca"
                            font.family: "Cozette1x"
                            renderType: Text.NativeRendering
                            font.pixelSize: 12
                            font.weight: Font.Normal
                        }

                        MouseArea {
                            id: rebootEntryMouse

                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onClicked: {
                                root.machineCommand = rebootEntryText.text;
                                root.setPaletteOpen(false);
                                Qt.callLater(() => Quickshell.execDetached(["@rebootToWindows@"]));
                            }
                        }
                    }
                }
            }
        }
    }
}
