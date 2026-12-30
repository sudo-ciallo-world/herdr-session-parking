"""Pass the optional Termote capability in memory to elevated local peers only.

The read-only v1 descriptor contains only discovery data. Never put titles,
credentials or the upgrade secret in files, command lines or the environment.
"""
import ctypes as c
from ctypes import wintypes as w
import os
import secrets

k=c.WinDLL('kernel32',use_last_error=True)
adv=c.WinDLL('advapi32',use_last_error=True)
class Attr(c.Structure):
    _fields_=[('size',w.DWORD),('acl',w.LPVOID),('inherit',w.BOOL)]
def bind(lib,name,result,*args):
    fn=getattr(lib,name)
    fn.argtypes=args
    fn.restype=result
    return fn
handle=w.HANDLE
ptr=w.LPVOID
num=w.DWORD
make=bind(k,'CreateFileMappingW',handle,handle,c.POINTER(Attr),num,num,num,w.LPCWSTR)
access=bind(k,'OpenFileMappingW',handle,num,w.BOOL,w.LPCWSTR)
view=bind(k,'MapViewOfFile',ptr,handle,num,num,num,c.c_size_t)
unmap=bind(k,'UnmapViewOfFile',w.BOOL,ptr)
close=bind(k,'CloseHandle',w.BOOL,handle)
free=bind(k,'LocalFree',handle,ptr)
convert=bind(adv,'ConvertStringSecurityDescriptorToSecurityDescriptorW',w.BOOL,w.LPCWSTR,num,c.POINTER(ptr),ptr)
def identifier(pid):
    return 'Local\\HerdrStatus-Termote-{}'.format(int(pid))
def publish():
    descriptor=ptr()
    if not convert('D:P(A;;GA;;;SY)(A;;GA;;;BA)',1,c.byref(descriptor),None):
        raise c.WinError(c.get_last_error())
    try:
        acl=Attr(c.sizeof(Attr),descriptor,False)
        obj=make(handle(-1),c.byref(acl),4,0,32,identifier(os.getpid()))
        error=c.get_last_error()
    finally:
        free(descriptor)
    if not obj or error==183:
        if obj:close(obj)
        raise c.WinError(error)
    try:
        data=secrets.token_bytes(32)
        memory=view(obj,2,0,0,32)
        if not memory:raise c.WinError(c.get_last_error())
        try:c.memmove(memory,data,32)
        finally:unmap(memory)
        return obj,data
    except Exception:
        close(obj)
        raise
def fetch(pid):
    obj=access(4,False,identifier(pid))
    if not obj:raise c.WinError(c.get_last_error())
    try:
        memory=view(obj,4,0,0,32)
        if not memory:raise c.WinError(c.get_last_error())
        try:return c.string_at(memory,32)
        finally:unmap(memory)
    finally:close(obj)
