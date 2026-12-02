'use strict';

const urlEl = document.getElementById('url');
const tokenEl = document.getElementById('token');
const statusEl = document.getElementById('status');
const folderPath = document.getElementById('folder-path');
const folderStatus = document.getElementById('folder-status');
const useFolder = document.getElementById('folder-use');
const clearFolder = document.getElementById('folder-clear');

chrome.storage.local.get(['bridgeUrl', 'bridgeToken'], (r) => {
  if (r.bridgeUrl) urlEl.value = r.bridgeUrl;
  if (r.bridgeToken) tokenEl.value = r.bridgeToken;
});

function requestFolder(message) {
  useFolder.disabled = true;
  clearFolder.disabled = true;
  chrome.runtime.sendMessage(message, (result) => {
    useFolder.disabled = false;
    clearFolder.disabled = false;
    if (chrome.runtime.lastError || !result) {
      folderStatus.textContent = 'The extension could not check the local folder.';
    } else if (result.ok === false) {
      folderStatus.textContent = result.message;
    } else {
      folderPath.value = result.path || '';
      folderStatus.textContent = result.scope ? 'Folder selected for text writes.' : 'Choose a folder to allow writes.';
    }
  });
}

function configureFolder(directory) {
  requestFolder({ type: 'awt:folder.configure', directory });
}

useFolder.addEventListener('click', () => {
  const directory = folderPath.value.trim();
  if (directory) configureFolder(directory);
  else folderStatus.textContent = 'Enter the full folder path.';
});
clearFolder.addEventListener('click', () => configureFolder(''));
requestFolder({ type: 'awt:folder.status' });

document.getElementById('save').addEventListener('click', () => {
  const url = urlEl.value.trim() || 'ws://127.0.0.1:8765';
  const token = tokenEl.value.trim();
  if (!token) {
    statusEl.textContent = 'Token is required.';
    return;
  }

  chrome.runtime.sendMessage({ type: 'awt:setConfig', url, token }, () => {
    statusEl.textContent = 'Saved. Connecting…';
    setTimeout(() => {
      chrome.runtime.sendMessage({ type: 'awt:status' }, (r) => {
        if (chrome.runtime.lastError) {
          statusEl.textContent = 'Saved. Open an AI tab to see connection status.';
          return;
        }
        statusEl.textContent = r && r.connected
          ? 'Connected ✓'
          : 'Saved, but not connected yet. Is the bridge running?';
      });
    }, 900);
  });
});
